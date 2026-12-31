/**
 * InvariantSnapshotAdapter implements InvariantSnapshotPort: one bounded,
 * read-only reading of the sentinel invariant probes. Every command runs as an
 * explicit argv array through a CommandExecutorPort (never a shell-interpolated
 * string), is bounded by the time left of the overall budget, and never takes
 * the conductor driver lock. A probe that cannot be read, in whole or part, is
 * `{ unavailable: true }` — never `0`, never an empty list, never healthy.
 *
 * Probes it runs itself: gate jobs and host slot occupancy per gate host
 * (INV1), the read-only status of each gate job of those hosts (INV1S2), worktree count (INV2),
 * free disk per root (INV3), driver restarts (INV6). The remaining
 * fields (gating runs, credit, seat error counts, lease, halt marker, journal
 * integrity, active-run worktrees) are read through injected readers; an absent reader is
 * `{ unavailable: true }`.
 *
 * Hostile-input rule: the options are read once, at construction, through own
 * data properties only (a getter or a Proxy is never invoked), and every
 * command result and reader answer is checked for shape before use. Nothing
 * raw (stdout, stderr, paths of failed commands) is ever returned.
 *
 * Cost bound: at most 4 + (3 x gate hosts with gating runs) + (disk roots) commands per read
 * (the job listing, the batched job-status read and the slot probe of each gate host),
 * each with a timeout of at most `perProbeTimeoutMs` and an output cap of
 * `maxBufferBytes`; parsing is linear in that capped output. A gate host with no
 * gating runs gets no gate command at all.
 */

import { types } from 'node:util';
import { snapshotPlainData } from '@fleet/shared';
import type { InvariantSnapshot } from '../../domain/invariant-checks.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  InvariantSnapshotPort,
  InvariantSnapshotProbeResult,
} from '../../application/ports/out/InvariantSnapshotPort.out-port.js';
import { DetachedGateJobs, type BatchJobStatus, type DetachedGateJobsOptions } from './DetachedGateJobs.helper.js';
import { LANE_BASE_REFS, laneKey } from './LaneRepositoryGit.helper.js';

const UNAVAILABLE = Object.freeze({ unavailable: true as const });
type Unavailable = typeof UNAVAILABLE;

type AdvisoryAgeState = 'open' | 'acknowledged' | 'acting' | 'recovered' | 'stale';
type AdvisoryAgeRow = {
  readonly state: AdvisoryAgeState;
  readonly openedAtIso: string;
  readonly actingAtIso: string | null;
};
const ADVISORY_AGE_STATES: ReadonlySet<string> = new Set([
  'open',
  'acknowledged',
  'acting',
  'recovered',
  'stale',
]);
const ADVISORY_AGE_KEYS = ['state', 'openedAtIso', 'actingAtIso'] as const;
const MAX_ADVISORY_AGE_ROWS = 512;
const ADVISORY_AGE_LIMITS = {
  maxDepth: 3,
  maxKeys: 4,
  maxArrayLength: MAX_ADVISORY_AGE_ROWS,
  maxNodes: 1 + MAX_ADVISORY_AGE_ROWS * 4,
  maxStringLength: 64,
} as const;

/** The live jobs one gate host lists: their run ids (`null` when a job carries none) and job references. */
interface GateHostJobs {
  readonly runIds: readonly (string | null)[];
  readonly refs: readonly string[];
}

/**
 * The newest job status of each key hash on one gate host, read once per host from the batched
 * read-only status script. An empty map means nothing could be read: every row of that host stays plain.
 */
interface GateHostJobStates {
  readonly newestByHash: ReadonlyMap<string, BatchJobStatus>;
}

/** What a row says about its newest gate job; nothing at all when that job cannot be judged. */
interface GateProgressFields {
  readonly newestJobState?: 'running' | 'other';
  readonly newestJobStartedAtIso?: string;
}

/** One run currently in its gating stage, as the run probe reports it. */
export interface InvariantGatingRun {
  readonly runId: string;
  readonly gatingSinceIso: string;
  /** The gate host name the run's gate job lives on. */
  readonly gateHost: string;
  /**
   * The 64-hex run id the gate job was started with, when known. Absent, presence can be established only
   * for a host that lists no job at all (every such run is without a job); otherwise it is ambiguous and
   * the whole reading is unavailable.
   */
  readonly gateRunId?: string;
  /**
   * The 24-hex hash of the run's current gate job key. A string: the run's jobs are the directories named
   * `<hash>-*`, and only those are listed. `null`: the run has stored no gate key, so no job of it can exist.
   * Absent (and no `gateRunId`): the run's job cannot be identified.
   */
  readonly gateKeyHash?: string | null;
}

/** An injected reader answers the probe's value, or `{ unavailable: true }`; a throw or a hang is unavailable. */
export type InvariantProbeReader = (deadlineMs: number) => Promise<unknown>;

export interface InvariantSnapshotAdapterOptions {
  /** Runs the driver-host commands (systemctl, journalctl, git, df). */
  readonly executor: CommandExecutorPort;
  /** Executors by host name for gate hosts and lane-host roots; a host that is missing is unavailable, never another host. */
  readonly hostExecutors?: Readonly<Record<string, CommandExecutorPort>>;
  readonly gateJobs?: DetachedGateJobsOptions;
  /** The host-wide gate-slot lock directory (`bin/gate-slot`'s `FLEET_V2_GATE_LOCK_DIR`). */
  readonly gateSlotLockDir?: string;
  /** The host-wide gate-slot count (`bin/gate-slot`'s `FLEET_V2_GATE_SLOTS`). */
  readonly gateSlotCount?: number;
  /** A user-unit name such as `fleet-v2-driver.service`. */
  readonly driverUnitName: string;
  readonly worktreeClonePath: string;
  /** The most worktrees the pool may hold: the capacity the margin is measured against. */
  readonly worktreeLimit: number;
  readonly worktreeFilesystemPath: string;
  /**
   * The host name (a key of `hostExecutors`) that owns the worktree clone and its filesystem, when
   * they are not on the driver host. Absent means the driver host. A name with no executor is
   * unavailable, never the driver host.
   */
  readonly worktreeHostName?: string;
  /**
   * The complete environment of the driver-unit probes (systemctl, journalctl) only, so a user
   * manager can be reached (XDG_RUNTIME_DIR). Other probes keep the executor's default environment.
   */
  readonly driverUnitEnv?: Readonly<Record<string, string>>;
  /** Extra roots to measure; `hostName` absent means the driver host. */
  readonly laneHostRoots?: readonly { readonly hostName?: string; readonly path: string }[];
  /** The restart-count window in minutes. */
  readonly restartWindowMinutes?: number;
  readonly perProbeTimeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly nowMs?: () => number;
  readonly readers?: {
    readonly gatingRuns?: InvariantProbeReader;
    readonly driverLease?: InvariantProbeReader;
    readonly haltMarker?: InvariantProbeReader;
    readonly journalIntegrity?: InvariantProbeReader;
    readonly creditBalance?: InvariantProbeReader;
    readonly seatStats?: InvariantProbeReader;
    /** INV10: the active runs' worktree placement and existence (see `readInvariantActiveRunWorktrees`). */
    readonly activeRunWorktrees?: InvariantProbeReader;
    readonly passTimings?: InvariantProbeReader;
    readonly seatChains?: InvariantProbeReader;
    readonly worktreeGc?: InvariantProbeReader;
    /**
     * The folders that the attempts' records call a lane repository, as a list of paths. git lists no such folder, so
     * those whose base commit the clone still keeps are added to the worktree count. Absent adds none.
     */
    readonly ownLanePaths?: InvariantProbeReader;
    readonly activeRunsBacklog?: InvariantProbeReader;
    /** The approved work orders nothing will start, oldest wait first; an absent reader is unavailable. */
    readonly strandedWorkOrders?: InvariantProbeReader;
    /** The failing files of recent failed gate checks, newest first; an absent reader is unavailable. */
    readonly gateRepeatFailures?: InvariantProbeReader;
    /** INV15: the Tier 2 runs waiting on the pre-merge review, oldest first; an absent reader is unavailable. */
    readonly premergePendingRuns?: InvariantProbeReader;
    /** INV16: the parked runs, oldest first; an absent reader is unavailable. */
    readonly parkedRuns?: InvariantProbeReader;
    /** INV17: the base branch's required-check state from the forge; an absent reader is unavailable. */
    readonly defaultBranchCi?: InvariantProbeReader;
    /** INV19: the telemetry export's configuration, pending count and last export; an absent reader is unavailable. */
    readonly telemetryExport?: InvariantProbeReader;
    /** INV23: the scheduled jobs against the operator's list; an absent reader is unavailable. */
    readonly scheduledJobs?: InvariantProbeReader;
    /** The stored advisories' state and times; an absent reader is unavailable. */
    readonly advisoryAge?: InvariantProbeReader;
    /** The reviewer-silence summaries of the recent review results; an absent reader is unavailable. */
    readonly reviewerSilence?: InvariantProbeReader;
  };
}

const UNIT_PATTERN = /^[A-Za-z0-9@._:-]{1,128}\.service$/;
const SAFE_ABSOLUTE_PATH = /^\/[A-Za-z0-9_@%+=:,./-]{0,255}$/;
const HOST_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const GATE_KEY_HASH_PATTERN = /^[0-9a-f]{24}$/;
const GATE_RUN_ID_PATTERN = /^[0-9a-f]{64}$/;
const ISO_OFFSET_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})([+-])(\d{2}):?(\d{2})\s/;
const DEFAULT_PER_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024;
const DEFAULT_GATE_SLOT_DIR = '/tmp';
const DEFAULT_GATE_SLOT_COUNT = 8;
const MAX_GATE_SLOT_COUNT = 64;
const MAX_GATING_RUNS = 512;
const MAX_ROOTS = 32;
/** The most key hashes one batched status read accepts; a host with more keeps its rows plain. */
const MAX_STATUS_HASHES = 128;
const KIB_PER_GIB = 1024 * 1024;

/**
 * Reads how many host gate-slot lock files are currently held. The lock directory and slot count are
 * positional parameters only (an optional third one names the lock table and is never passed in
 * production; it lets a test supply a fixture). An absent lock directory answers `held=0` (no slot
 * mechanism to read); a directory that exists but cannot be searched, an unreadable lock table, or a
 * lock file whose device or inode cannot be read answers `held=unknown`, never `held=0` — an unreadable
 * slot state is never an idle host.
 *
 * A lock counts as held only when it is a holder of the kind `bin/gate-slot` takes (an exclusive `flock`: a
 * `FLOCK ADVISORY WRITE` row; a POSIX record lock, a shared lock and a waiting row, which the table writes
 * with a `->` after its number, are not holders) and its row names the lock file's own device and inode: the table
 * writes the device as hex `MAJ:MIN:INODE`, `stat` gives it as one number, which is split with the
 * kernel's own rule. A row with the file's inode on another device could be a different file (a
 * foreign filesystem) or the same file seen through a layer whose device number differs (btrfs, overlay,
 * a bind mount): the two cannot be told apart, so that answers `held=unknown`, never held. The probe
 * never opens a lock file for writing, never takes a slot, reads only the lock table and lock-file
 * device and inode numbers, and writes nothing.
 */
const GATE_SLOT_SCRIPT = String.raw`dir=$1; n=$2; locks=$3
if [ -z "$locks" ]; then locks=/proc/locks; fi
if [ ! -d "$dir" ]; then echo 'held=0'; exit 0; fi
if [ ! -x "$dir" ]; then echo 'held=unknown'; exit 0; fi
if [ ! -r "$locks" ]; then echo 'held=unknown'; exit 0; fi
held=0; i=1
while [ "$i" -le "$n" ]; do
  f="$dir/fleet-v2-gate-slot.$i"
  if [ -e "$f" ]; then
    ino=$(stat -c %i -- "$f" 2>/dev/null)
    dev=$(stat -c %d -- "$f" 2>/dev/null)
    case $ino in ''|*[!0-9]*) ino= ;; esac
    case $dev in ''|*[!0-9]*) dev= ;; esac
    if [ -z "$ino" ] || [ -z "$dev" ]; then echo 'held=unknown'; exit 0; fi
    major=$(( ((dev >> 8) & 4095) | ((dev >> 32) & ~4095) ))
    minor=$(( (dev & 255) | ((dev >> 12) & ~255) ))
    key=$(printf '%02x:%02x:%s' "$major" "$minor" "$ino")
    if grep -Eq "^[0-9]+: FLOCK +ADVISORY +WRITE [0-9]+ $key " "$locks"; then
      held=$((held + 1))
    elif grep -Eq "^[0-9]+: FLOCK +ADVISORY +WRITE [0-9]+ [0-9a-f]+:[0-9a-f]+:$ino " "$locks"; then
      echo 'held=unknown'; exit 0
    fi
  fi
  i=$((i + 1))
done
echo "held=$held"
exit 0`;

function own(record: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function commandOk(result: unknown): result is CommandRunResult {
  return (
    isPlain(result) &&
    result.exitCode === 0 &&
    result.signal === null &&
    result.error === undefined &&
    result.errorCode === undefined &&
    typeof result.stdout === 'string'
  );
}

interface ResolvedOptions {
  readonly executor: CommandExecutorPort;
  readonly hostExecutors: ReadonlyMap<string, CommandExecutorPort>;
  readonly gateJobs: DetachedGateJobsOptions;
  readonly gateSlotLockDir: string;
  readonly gateSlotCount: number;
  readonly driverUnitName: string;
  readonly worktreeClonePath: string;
  readonly worktreeLimit: number;
  readonly worktreeFilesystemPath: string;
  readonly worktreeHostName: string | null;
  readonly driverUnitEnv: Readonly<Record<string, string>> | null;
  readonly roots: readonly { readonly hostName: string | null; readonly path: string }[];
  readonly restartWindowMinutes: number;
  readonly perProbeTimeoutMs: number;
  readonly maxBufferBytes: number;
  readonly nowMs: () => number;
  readonly readers: Readonly<Record<string, InvariantProbeReader | undefined>>;
}

function isExecutor(value: unknown): value is CommandExecutorPort {
  return typeof value === 'object' && value !== null && typeof (value as { run?: unknown }).run === 'function';
}

/** Reads the options once through own data properties; null when anything is malformed. */
function resolveOptions(raw: unknown): ResolvedOptions | null {
  try {
    if (!isPlain(raw)) return null;
    const executor = own(raw, 'executor');
    const unit = own(raw, 'driverUnitName');
    const clone = own(raw, 'worktreeClonePath');
    const limit = own(raw, 'worktreeLimit');
    const fsPath = own(raw, 'worktreeFilesystemPath');
    if (!isExecutor(executor) || typeof unit !== 'string' || !UNIT_PATTERN.test(unit)) return null;
    if (typeof clone !== 'string' || !SAFE_ABSOLUTE_PATH.test(clone) || clone.split('/').includes('..')) return null;
    if (typeof fsPath !== 'string' || !SAFE_ABSOLUTE_PATH.test(fsPath) || fsPath.split('/').includes('..')) return null;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) return null;

    const hostExecutors = new Map<string, CommandExecutorPort>();
    const hosts = own(raw, 'hostExecutors');
    if (hosts !== undefined) {
      if (!isPlain(hosts)) return null;
      for (const name of Object.keys(hosts)) {
        const hostExecutor = own(hosts, name);
        if (!HOST_NAME_PATTERN.test(name) || !isExecutor(hostExecutor)) return null;
        hostExecutors.set(name, hostExecutor);
      }
    }

    const wtHost = own(raw, 'worktreeHostName');
    if (wtHost !== undefined && (typeof wtHost !== 'string' || !HOST_NAME_PATTERN.test(wtHost))) return null;
    const worktreeHostName = wtHost ?? null;

    let driverUnitEnv: Record<string, string> | null = null;
    const envRaw = own(raw, 'driverUnitEnv');
    if (envRaw !== undefined) {
      if (!isPlain(envRaw)) return null;
      const keys = Object.keys(envRaw);
      if (keys.length > 16) return null;
      driverUnitEnv = {};
      for (const key of keys) {
        const value = own(envRaw, key);
        if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || typeof value !== 'string' || value.length > 4096 || value.includes('\0')) return null;
        driverUnitEnv[key] = value;
      }
    }

    const roots: { hostName: string | null; path: string }[] = [{ hostName: worktreeHostName, path: fsPath }];
    const laneRoots = own(raw, 'laneHostRoots');
    if (laneRoots !== undefined) {
      if (!Array.isArray(laneRoots) || laneRoots.length > MAX_ROOTS) return null;
      for (let i = 0; i < laneRoots.length; i += 1) {
        const entry: unknown = Object.getOwnPropertyDescriptor(laneRoots, i)?.value;
        if (!isPlain(entry)) return null;
        const path = own(entry, 'path');
        const hostName = own(entry, 'hostName');
        if (typeof path !== 'string' || !SAFE_ABSOLUTE_PATH.test(path) || path.split('/').includes('..')) return null;
        if (hostName !== undefined && (typeof hostName !== 'string' || !HOST_NAME_PATTERN.test(hostName))) return null;
        roots.push({ hostName: hostName ?? null, path });
      }
    }

    const gateRaw = own(raw, 'gateJobs');
    let gateJobs: DetachedGateJobsOptions = {};
    if (gateRaw !== undefined) {
      if (!isPlain(gateRaw)) return null;
      const root = own(gateRaw, 'root');
      const ptrace = own(gateRaw, 'ptraceScopeFile');
      if ((root !== undefined && typeof root !== 'string') || (ptrace !== undefined && typeof ptrace !== 'string')) return null;
      gateJobs = {
        ...(root !== undefined ? { root } : {}),
        ...(ptrace !== undefined ? { ptraceScopeFile: ptrace } : {}),
      };
    }

    const lockDirDescriptor = Object.getOwnPropertyDescriptor(raw, 'gateSlotLockDir');
    if (lockDirDescriptor !== undefined && !('value' in lockDirDescriptor)) return null;
    const gateSlotLockDir = lockDirDescriptor?.value ?? DEFAULT_GATE_SLOT_DIR;
    if (
      typeof gateSlotLockDir !== 'string' ||
      !SAFE_ABSOLUTE_PATH.test(gateSlotLockDir) ||
      gateSlotLockDir.includes('..')
    ) {
      return null;
    }

    const slotCountDescriptor = Object.getOwnPropertyDescriptor(raw, 'gateSlotCount');
    if (slotCountDescriptor !== undefined && !('value' in slotCountDescriptor)) return null;
    const gateSlotCount = slotCountDescriptor?.value ?? DEFAULT_GATE_SLOT_COUNT;
    if (
      typeof gateSlotCount !== 'number' ||
      !Number.isInteger(gateSlotCount) ||
      gateSlotCount < 1 ||
      gateSlotCount > MAX_GATE_SLOT_COUNT
    ) {
      return null;
    }

    const numberOr = (key: string, fallback: number, min: number, max: number): number | null => {
      const value = own(raw, key);
      if (value === undefined) return fallback;
      return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;
    };
    const restartWindowMinutes = numberOr('restartWindowMinutes', 60, 1, 1440);
    const perProbeTimeoutMs = numberOr('perProbeTimeoutMs', DEFAULT_PER_PROBE_TIMEOUT_MS, 1, 600_000);
    const maxBufferBytes = numberOr('maxBufferBytes', DEFAULT_MAX_BUFFER_BYTES, 1024, 4 * 1024 * 1024);
    if (restartWindowMinutes === null || perProbeTimeoutMs === null || maxBufferBytes === null) return null;

    const nowRaw = own(raw, 'nowMs');
    if (nowRaw !== undefined && typeof nowRaw !== 'function') return null;

    const readers: Record<string, InvariantProbeReader | undefined> = {};
    const readersRaw = own(raw, 'readers');
    if (readersRaw !== undefined) {
      if (!isPlain(readersRaw)) return null;
      for (const key of ['gatingRuns', 'driverLease', 'haltMarker', 'journalIntegrity', 'creditBalance', 'seatStats', 'activeRunWorktrees', 'passTimings', 'seatChains', 'worktreeGc', 'ownLanePaths', 'activeRunsBacklog', 'strandedWorkOrders', 'gateRepeatFailures', 'premergePendingRuns', 'parkedRuns', 'defaultBranchCi', 'telemetryExport', 'scheduledJobs', 'advisoryAge', 'reviewerSilence']) {
        const reader = own(readersRaw, key);
        if (reader !== undefined && typeof reader !== 'function') return null;
        readers[key] = reader as InvariantProbeReader | undefined;
      }
    }

    return {
      executor,
      hostExecutors,
      gateJobs,
      gateSlotLockDir,
      gateSlotCount,
      driverUnitName: unit,
      worktreeClonePath: clone,
      worktreeLimit: limit,
      worktreeFilesystemPath: fsPath,
      worktreeHostName,
      driverUnitEnv,
      roots,
      restartWindowMinutes,
      perProbeTimeoutMs,
      maxBufferBytes,
      nowMs: (nowRaw as (() => number) | undefined) ?? (() => Date.now()),
      readers,
    };
  } catch {
    return null;
  }
}

export class InvariantSnapshotAdapter implements InvariantSnapshotPort {
  private readonly options: ResolvedOptions | null;

  constructor(options: InvariantSnapshotAdapterOptions) {
    this.options = resolveOptions(options);
  }

  async read(deadlineMs: number): Promise<InvariantSnapshotProbeResult> {
    try {
      const o = this.options;
      if (o === null) {
        return { ok: false, reason: 'unavailable' };
      }
      if (typeof deadlineMs !== 'number' || !Number.isFinite(deadlineMs) || deadlineMs <= 0) {
        return { ok: true, snapshot: allUnavailable() };
      }
      const startedAt = o.nowMs();
      const remaining = (): number => {
        const left = deadlineMs - (o.nowMs() - startedAt);
        return Number.isFinite(left) ? left : 0;
      };
      const budgeted = async <T>(probe: (ms: number) => Promise<T | Unavailable>): Promise<T | Unavailable> => {
        const ms = remaining();
        if (!(ms > 0)) return UNAVAILABLE;
        try {
          return await probe(ms);
        } catch {
          return UNAVAILABLE;
        }
      };
      const injected = async (key: string): Promise<unknown> =>
        budgeted(async (ms) => {
          const reader = o.readers[key];
          return reader === undefined ? UNAVAILABLE : withDeadline(reader(ms), ms);
        });

      const [
        gatingRuns,
        worktreeCapacity,
        diskFreeGiB,
        driverRestarts,
        driverLease,
        haltMarker,
        journalIntegrity,
        creditBalance,
        seatStats,
        activeRunWorktrees,
        passTimings,
        seatChains,
        worktreeGc,
        activeRunsBacklog,
        strandedWorkOrders,
        gateRepeatFailures,
        premergePendingRuns,
        parkedRuns,
        defaultBranchCi,
        telemetryExport,
        scheduledJobs,
        advisoryAge,
        reviewerSilence,
      ] = await Promise.all([
        budgeted((ms) => this.gatingStalls(o, ms, injected)),
        budgeted((ms) => this.worktrees(o, ms)),
        budgeted((ms) => this.disks(o, ms)),
        budgeted((ms) => this.restarts(o, ms)),
        injected('driverLease'),
        injected('haltMarker'),
        injected('journalIntegrity'),
        injected('creditBalance'),
        injected('seatStats'),
        injected('activeRunWorktrees'),
        injected('passTimings'),
        injected('seatChains'),
        injected('worktreeGc'),
        injected('activeRunsBacklog'),
        injected('strandedWorkOrders'),
        injected('gateRepeatFailures'),
        injected('premergePendingRuns'),
        injected('parkedRuns'),
        injected('defaultBranchCi'),
        injected('telemetryExport'),
        injected('scheduledJobs'),
        budgeted(async () => parseAdvisoryAge(await injected('advisoryAge')) ?? UNAVAILABLE),
        injected('reviewerSilence'),
      ]);
      const snapshot = {
        gatingStalls: gatingRuns,
        worktreeCapacity,
        diskFreeGiB,
        creditBalance,
        seatStats,
        driverRestarts,
        driverLease,
        haltMarker,
        journalIntegrity,
        activeRunWorktrees,
        passTimings,
        seatChains,
        worktreeGc,
        activeRunsBacklog,
        strandedWorkOrders,
        gateRepeatFailures,
        premergePendingRuns,
        parkedRuns,
        defaultBranchCi,
        telemetryExport,
        scheduledJobs,
        advisoryAge,
        reviewerSilence,
      };
      return { ok: true, snapshot: snapshot as unknown as InvariantSnapshot };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  private async run(
    executor: CommandExecutorPort,
    o: ResolvedOptions,
    argv: readonly string[],
    remainingMs: number,
    env?: Readonly<Record<string, string>>,
  ): Promise<string | null> {
    try {
      const result: unknown = await executor.run(argv, {
        timeoutMs: Math.max(1, Math.min(o.perProbeTimeoutMs, remainingMs)),
        maxBufferBytes: o.maxBufferBytes,
        ...(env === undefined ? {} : { env }),
      });
      return commandOk(result) ? result.stdout : null;
    } catch {
      return null;
    }
  }

  private async gateSlotHeld(
    executor: CommandExecutorPort,
    o: ResolvedOptions,
    remainingMs: number,
  ): Promise<number | null> {
    const out = await this.run(
      executor,
      o,
      ['sh', '-c', GATE_SLOT_SCRIPT, 'fleet-gate-slots', o.gateSlotLockDir, String(o.gateSlotCount)],
      remainingMs,
    );
    if (out === null) return null;
    const match = /^held=(\d{1,3})$/.exec(out.trim());
    return match === null ? null : Number(match[1]);
  }

  /**
   * Bounds the batched detached-gate status read by both the per-probe budget and the time left in
   * the overall sentinel read. The helper asks for its own fixed timeout, so the bound must be
   * applied at this boundary rather than left to that caller.
   */
  private boundedExecutor(
    executor: CommandExecutorPort,
    o: ResolvedOptions,
    remainingMs: () => number,
  ): CommandExecutorPort {
    return {
      run: async (argv, options) => {
        const left = remainingMs();
        if (!(left >= 1)) {
          return {
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: '',
            error: 'timeout',
            errorCode: 'timeout',
          };
        }
        return executor.run(argv, {
          ...options,
          timeoutMs: Math.max(1, Math.min(o.perProbeTimeoutMs, left, options?.timeoutMs ?? left)),
        });
      },
    };
  }

  private async gatingStalls(
    o: ResolvedOptions,
    remainingMs: number,
    injected: (key: string) => Promise<unknown>,
  ): Promise<unknown> {
    const probeStartedAt = o.nowMs();
    const probeRemaining = (): number => {
      const elapsed = o.nowMs() - probeStartedAt;
      const left = remainingMs - elapsed;
      return Number.isFinite(left) ? Math.max(0, Math.min(remainingMs, left)) : 0;
    };
    const runs = parseGatingRuns(await injected('gatingRuns'));
    if (runs === null) return UNAVAILABLE;
    const jobsByHost = new Map<string, GateHostJobs>();
    const heldByHost = new Map<string, number>();
    const statesByHost = new Map<string, GateHostJobStates>();
    for (const host of new Set(runs.map((run) => run.gateHost))) {
      const executor = o.hostExecutors.get(host);
      if (executor === undefined) return UNAVAILABLE;
      const hostRuns = runs.filter((run) => run.gateHost === host);
      // Only a host whose every run names its jobs by key hash is listed by those hashes; any other run needs
      // the whole directory, which is bounded and refused (unknown) when it is cut at the cap.
      const byHash = hostRuns.every((run) => run.gateRunId === undefined && run.gateKeyHash !== undefined);
      const keyHashes = [...new Set(hostRuns.flatMap((run) => (typeof run.gateKeyHash === 'string' ? [run.gateKeyHash] : [])))];
      const listRemaining = probeRemaining();
      if (!(listRemaining > 0)) return UNAVAILABLE;
      const gateJobs = new DetachedGateJobs(executor, o.gateJobs);
      const listed = await gateJobs.listJobs({
        timeoutMs: Math.min(o.perProbeTimeoutMs, listRemaining),
        maxBufferBytes: o.maxBufferBytes,
        ...(byHash ? { keyHashes } : {}),
      });
      if (!listed.ok) return UNAVAILABLE;
      const live = listed.jobs.filter((job) => job.state === 'running' || job.state === 'finished');
      jobsByHost.set(host, { runIds: live.map((job) => job.runId), refs: live.map((job) => job.jobRef) });
      // INV1S2: the read-only statuses of this host's own job directories, one batched read. A refused
      // batch leaves every row of this host plain (judged as today), never a count of zero stalls.
      statesByHost.set(host, await this.gateJobStates(executor, o, keyHashes, probeRemaining));
      const slotRemaining = probeRemaining();
      if (!(slotRemaining > 0)) return UNAVAILABLE;
      const held = await this.gateSlotHeld(executor, o, slotRemaining);
      if (held === null) return UNAVAILABLE;
      heldByHost.set(host, held);
    }
    return pairGatingRuns(runs, jobsByHost, heldByHost, o.gateSlotCount, statesByHost) ?? UNAVAILABLE;
  }

  /**
   * The newest job status of each key hash on one gate host, read in ONE batched read-only script run.
   * A refused batch, a host with more hashes than the batch accepts, or an empty hash list leaves the
   * host's rows plain: nothing is known about any job there. Never throws.
   */
  private async gateJobStates(
    executor: CommandExecutorPort,
    o: ResolvedOptions,
    keyHashes: readonly string[],
    remainingMs: () => number,
  ): Promise<GateHostJobStates> {
    const empty: GateHostJobStates = { newestByHash: new Map() };
    if (keyHashes.length === 0 || keyHashes.length > MAX_STATUS_HASHES) return empty;
    try {
      const gateJobs = new DetachedGateJobs(this.boundedExecutor(executor, o, remainingMs), o.gateJobs);
      const read = await gateJobs.readStatuses(keyHashes);
      if (!read.ok) return empty;
      const newestByHash = new Map<string, BatchJobStatus>();
      const tied = new Set<string>();
      for (const status of read.statuses.values()) {
        const hash = status.jobRef.slice(0, 24);
        const seen = newestByHash.get(hash);
        if (seen === undefined || status.startSec > seen.startSec) {
          newestByHash.set(hash, status);
          tied.delete(hash);
        } else if (status.startSec === seen.startSec) {
          tied.add(hash);
        }
      }
      // Start times are whole seconds: which of two equal ones is newer is not known, so the row stays plain.
      for (const hash of tied) newestByHash.delete(hash);
      return { newestByHash };
    } catch {
      return empty;
    }
  }

  /** The lane repositories of the clone, by record; null when they cannot be counted. A clone without any is not asked. */
  private async ownLanes(executor: CommandExecutorPort, o: ResolvedOptions, remainingMs: () => number): Promise<number | null> {
    const reader = o.readers.ownLanePaths;
    if (reader === undefined) return 0;
    let paths: unknown;
    try {
      const ms = remainingMs();
      if (ms <= 0) return null;
      paths = await withDeadline(reader(ms), ms);
    } catch {
      return null;
    }
    if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')) return null;
    if (paths.length === 0) return 0;
    const argv = ['git', '--no-optional-locks', '-C', o.worktreeClonePath, 'for-each-ref', '--format=%(refname)', `${LANE_BASE_REFS}/`];
    const refs = await this.run(executor, o, argv, remainingMs());
    if (refs === null || (refs !== '' && !refs.endsWith('\n'))) return null;
    const kept = new Set(refs.split('\n').map((ref) => ref.slice(ref.lastIndexOf('/') + 1)));
    return [...new Set(paths)].filter((path) => kept.has(laneKey(path))).length;
  }

  private async worktrees(o: ResolvedOptions, remainingMs: number): Promise<unknown> {
    const deadlineMs = o.nowMs() + remainingMs;
    const wtExecutor = o.worktreeHostName === null ? o.executor : o.hostExecutors.get(o.worktreeHostName);
    if (wtExecutor === undefined) return UNAVAILABLE;
    const out = await this.run(
      wtExecutor,
      o,
      ['git', '--no-optional-locks', '-C', o.worktreeClonePath, 'worktree', 'list', '--porcelain'],
      remainingMs,
    );
    if (out === null || !out.startsWith('worktree ') || !out.endsWith('\n\n')) return UNAVAILABLE;
    let stanzas = 0;
    let heads = 0;
    for (const line of out.split('\n')) {
      if (line === '') continue;
      if (line.startsWith('worktree ')) stanzas += 1;
      else if (line.startsWith('HEAD ')) heads += 1;
      else if (line !== 'bare' && line !== 'detached' && !/^(branch|locked|prunable)( |$)/.test(line)) return UNAVAILABLE;
    }
    // A complete porcelain listing ends each stanza, the last included, with a blank line.
    // Every non-bare stanza carries a HEAD line; a truncated listing is unavailable, not a smaller pool.
    if (stanzas === 0 || heads > stanzas || heads < stanzas - (out.includes('\nbare') ? 1 : 0)) return UNAVAILABLE;
    const ownLanes = await this.ownLanes(wtExecutor, o, () => deadlineMs - o.nowMs());
    if (ownLanes === null) return UNAVAILABLE;
    // The first stanza is the main clone; the rest are pool worktrees.
    return { available: o.worktreeLimit, active: Math.max(0, stanzas - 1) + ownLanes };
  }

  private async disks(o: ResolvedOptions, remainingMs: number): Promise<unknown> {
    const readings: { root: string; freeGiB: number }[] = [];
    for (const root of o.roots) {
      const executor = root.hostName === null ? o.executor : o.hostExecutors.get(root.hostName);
      if (executor === undefined) return UNAVAILABLE;
      const out = await this.run(executor, o, ['df', '-P', '-k', root.path], remainingMs);
      if (out === null) return UNAVAILABLE;
      const lines = out.split('\n').filter((line) => line.trim() !== '');
      const fields = (lines.at(-1) ?? '').trim().split(/\s+/);
      if (lines.length < 2 || fields.length < 6) return UNAVAILABLE;
      const total = Number(fields[1]);
      const available = Number(fields[3]);
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(available) || total <= 0 || available < 0 || available > total) {
        return UNAVAILABLE;
      }
      readings.push({ root: root.path, freeGiB: available / KIB_PER_GIB });
    }
    return readings;
  }

  private async restarts(o: ResolvedOptions, remainingMs: number): Promise<unknown> {
    const shown = await this.run(
      o.executor,
      o,
      ['systemctl', '--user', 'show', o.driverUnitName, '--property=ActiveState,NRestarts'],
      remainingMs,
      o.driverUnitEnv ?? undefined,
    );
    if (shown === null) return UNAVAILABLE;
    const props = new Map<string, string>();
    for (const line of shown.split('\n')) {
      const at = line.indexOf('=');
      if (at > 0) props.set(line.slice(0, at), line.slice(at + 1).trim());
    }
    const state = props.get('ActiveState');
    const count = props.get('NRestarts');
    if (state === undefined || state === '' || count === undefined || !/^\d{1,9}$/.test(count)) return UNAVAILABLE;
    if (Number(count) === 0) return [];
    const sinceSec = Math.floor((o.nowMs() - o.restartWindowMinutes * 60_000) / 1000);
    const journal = await this.run(
      o.executor,
      o,
      ['journalctl', '--user', '-u', o.driverUnitName, '--since', `@${sinceSec}`, '--no-pager', '-q', '-o', 'short-iso'],
      Math.max(1, remainingMs - 1),
      o.driverUnitEnv ?? undefined,
    );
    if (journal === null) return UNAVAILABLE;
    const times: string[] = [];
    for (const line of journal.split('\n')) {
      if (!line.includes('Scheduled restart job')) continue;
      const match = ISO_OFFSET_PATTERN.exec(line);
      if (match === null) return UNAVAILABLE;
      times.push(`${match[1]}${match[2]}${match[3]}:${match[4]}`);
      if (times.length >= 512) break;
    }
    return times;
  }
}

function allUnavailable(): InvariantSnapshot {
  const snapshot = {
    gatingStalls: UNAVAILABLE,
    worktreeCapacity: UNAVAILABLE,
    diskFreeGiB: UNAVAILABLE,
    creditBalance: UNAVAILABLE,
    seatStats: UNAVAILABLE,
    driverRestarts: UNAVAILABLE,
    driverLease: UNAVAILABLE,
    haltMarker: UNAVAILABLE,
    journalIntegrity: UNAVAILABLE,
    activeRunWorktrees: UNAVAILABLE,
    passTimings: UNAVAILABLE,
    seatChains: UNAVAILABLE,
    worktreeGc: UNAVAILABLE,
    activeRunsBacklog: UNAVAILABLE,
    strandedWorkOrders: UNAVAILABLE,
    gateRepeatFailures: UNAVAILABLE,
    premergePendingRuns: UNAVAILABLE,
    parkedRuns: UNAVAILABLE,
    defaultBranchCi: UNAVAILABLE,
    telemetryExport: UNAVAILABLE,
    scheduledJobs: UNAVAILABLE,
    advisoryAge: UNAVAILABLE,
    reviewerSilence: UNAVAILABLE,
  };
  return snapshot;
}

/** Races a promise against a deadline; a late answer is unavailable. */
function withDeadline(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  pending.catch(() => undefined);
  const timeout = new Promise<Unavailable>((resolve) => {
    timer = setTimeout(() => resolve(UNAVAILABLE), ms);
  });
  return Promise.race([pending, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** The advisory-age reading, validated; null when unavailable or malformed. */
function parseAdvisoryAge(reading: unknown): readonly AdvisoryAgeRow[] | null {
  const snapshot = snapshotPlainData(reading, types.isProxy, ADVISORY_AGE_LIMITS);
  if (!snapshot.ok || !Array.isArray(snapshot.value)) return null;
  const rows: AdvisoryAgeRow[] = [];
  for (const raw of snapshot.value) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const entry = raw as Record<string, unknown>;
    const keys = Object.keys(entry);
    if (keys.length !== ADVISORY_AGE_KEYS.length || !ADVISORY_AGE_KEYS.every((key) => keys.includes(key))) {
      return null;
    }
    const state = entry.state;
    const openedAtIso = entry.openedAtIso;
    const actingAtIso = entry.actingAtIso;
    if (typeof state !== 'string' || !ADVISORY_AGE_STATES.has(state)) return null;
    if (!isZonedIsoDateTime(openedAtIso)) return null;
    if (actingAtIso !== null && !isZonedIsoDateTime(actingAtIso)) return null;
    rows.push({ state: state as AdvisoryAgeState, openedAtIso, actingAtIso });
  }
  return rows;
}

/** The gating-run reading, validated; null when unavailable or malformed. */
function parseGatingRuns(reading: unknown): readonly InvariantGatingRun[] | null {
  if (!Array.isArray(reading) || reading.length > MAX_GATING_RUNS) return null;
  const runs: InvariantGatingRun[] = [];
  for (let i = 0; i < reading.length; i += 1) {
    const entry: unknown = Object.getOwnPropertyDescriptor(reading, i)?.value;
    if (!isPlain(entry)) return null;
    const runId = own(entry, 'runId');
    const since = own(entry, 'gatingSinceIso');
    const gateHost = own(entry, 'gateHost');
    const gateRunId = own(entry, 'gateRunId');
    if (
      typeof runId !== 'string' ||
      typeof since !== 'string' ||
      typeof gateHost !== 'string' ||
      !HOST_NAME_PATTERN.test(gateHost) ||
      (gateRunId !== undefined && (typeof gateRunId !== 'string' || !GATE_RUN_ID_PATTERN.test(gateRunId)))
    ) {
      return null;
    }
    const gateKeyHash = own(entry, 'gateKeyHash');
    if (gateKeyHash !== undefined && gateKeyHash !== null && (typeof gateKeyHash !== 'string' || !GATE_KEY_HASH_PATTERN.test(gateKeyHash))) {
      return null;
    }
    runs.push({
      runId,
      gatingSinceIso: since,
      gateHost,
      ...(gateRunId !== undefined ? { gateRunId } : {}),
      ...(gateKeyHash !== undefined ? { gateKeyHash } : {}),
    });
  }
  return runs;
}

/**
 * The state and start time of the row's newest gate job, and nothing at all when the row cannot be judged:
 * a run without a key hash (it stored no gate key), or one whose newest job could not be read (the directory
 * was swept, or the listing is of another host). Only `RUNNING`, which the host proves by a live process,
 * reads as running; every other state is `other`.
 */
function gateProgressFields(
  run: InvariantGatingRun,
  statesByHost: ReadonlyMap<string, GateHostJobStates>,
): GateProgressFields {
  if (typeof run.gateKeyHash !== 'string') return {};
  const status = statesByHost.get(run.gateHost)?.newestByHash.get(run.gateKeyHash);
  if (status === undefined) return {};
  const startedMs = status.startSec * 1000;
  // A time outside the representable range proves nothing; the row stays plain.
  if (!Number.isFinite(startedMs) || Math.abs(startedMs) > 8.64e15) return {};
  const startedAtIso = new Date(startedMs).toISOString();
  if (!isZonedIsoDateTime(startedAtIso)) return {};
  return { newestJobState: status.state === 'RUNNING' ? 'running' : 'other', newestJobStartedAtIso: startedAtIso };
}

/**
 * The `{ runId, gatingSinceIso, jobPresent }` rows, or null when presence cannot be established. A run with a
 * known gate run id is present when its host lists a job with that id. A run without one has no identity to
 * match: it is certainly without a job when its host lists no job at all, and otherwise ambiguous, which makes
 * the whole reading unavailable rather than letting an unrelated job stand in for it. A run without a job on a
 * host whose gate slots are all held is queued for a slot, not missing it.
 *
 * INV1S2: each row also carries what its newest job's read-only status says, so the check can tell a gate
 * whose newest job is still running from one that is stuck. A row whose status cannot be read stays
 * plain: it is judged exactly as before.
 */
function pairGatingRuns(
  runs: readonly InvariantGatingRun[],
  jobsByHost: ReadonlyMap<string, GateHostJobs>,
  heldByHost: ReadonlyMap<string, number>,
  gateSlotCount: number,
  statesByHost: ReadonlyMap<string, GateHostJobStates>,
): readonly {
  readonly runId: string;
  readonly gatingSinceIso: string;
  readonly jobPresent: boolean;
  readonly waitingForSlot: boolean;
  readonly newestJobState?: 'running' | 'other';
  readonly newestJobStartedAtIso?: string;
}[] | null {
  const rows: {
    runId: string;
    gatingSinceIso: string;
    jobPresent: boolean;
    waitingForSlot: boolean;
    newestJobState?: 'running' | 'other';
    newestJobStartedAtIso?: string;
  }[] = [];
  const push = (run: InvariantGatingRun, jobPresent: boolean): void => {
    const waitingForSlot = !jobPresent && (heldByHost.get(run.gateHost) ?? 0) >= gateSlotCount;
    rows.push({
      runId: run.runId,
      gatingSinceIso: run.gatingSinceIso,
      jobPresent,
      waitingForSlot,
      ...gateProgressFields(run, statesByHost),
    });
  };
  for (const run of runs) {
    const hostJobs = jobsByHost.get(run.gateHost) ?? { runIds: [], refs: [] };
    const jobs = hostJobs.runIds;
    if (run.gateKeyHash === null) {
      push(run, false);
    } else if (typeof run.gateKeyHash === 'string') {
      const prefix = run.gateKeyHash + '-';
      push(run, hostJobs.refs.some((ref) => ref.startsWith(prefix)));
    } else if (run.gateRunId !== undefined) {
      push(run, jobs.includes(run.gateRunId));
    } else if (jobs.length === 0) {
      push(run, false);
    } else {
      return null;
    }
  }
  return rows;
}
