/**
 * The lane repositories of one clone that no run cleans up any more, for the passes that look at a whole clone. Which
 * folder is a lane repository comes from the attempts' records and from the base commits the clone keeps, never from
 * what lies on the disk.
 */
import type { AttemptRecord, AttemptRunnerRecord } from '../../domain/execution-records.js';
import type { LaneRepositoryPort } from '../ports/out/LaneRepositoryPort.out-port.js';
import { ownLaneOf, ownLaneReason, type OwnLane, type OwnLaneCleanupPort } from './own-lane-cleanup.js';

export type LaneBaseListPort = Pick<LaneRepositoryPort, 'listLaneBases'>;
export type KeptOwnLanesPort = OwnLaneCleanupPort & LaneBaseListPort;

/** One clone, on the host that holds its lane folders. */
export interface OwnLaneClone {
  readonly clonePath: string;
  readonly worktreeRoot: string;
  readonly hostName: string;
  readonly repositoryAddress: unknown;
  readonly recordedHost: AttemptRunnerRecord;
}

/** A base commit the clone keeps for a lane folder that a record names. */
export interface KeptOwnLane<Port = OwnLaneCleanupPort> {
  readonly attempt: AttemptRecord;
  readonly branchName: string;
  readonly lane: OwnLane<Port>;
}

export interface KeptOwnLanes<Port = OwnLaneCleanupPort> {
  readonly kind: 'listed';
  readonly lanes: readonly KeptOwnLane<Port>[];
  /** Bases kept for a folder that no record calls a lane repository; the path only when it was one of `folders`. */
  readonly unrecorded: readonly { readonly branchName: string; readonly worktreePath: string | null }[];
}

/** The latest attempt for each folder of the clone, when its record says that the folder is a lane repository. */
export function ownLaneRecords(
  attempts: readonly AttemptRecord[],
  clone: Pick<OwnLaneClone, 'worktreeRoot' | 'hostName'>,
  worktreeHostOf: (hostName: string) => string | undefined = () => undefined,
): ReadonlyMap<string, AttemptRecord> {
  const latest = new Map<string, AttemptRecord>();
  for (const attempt of attempts) {
    const host = attempt.runner?.hostName;
    if (typeof host !== 'string' || (worktreeHostOf(host) ?? host) !== clone.hostName || !attempt.worktreePath.startsWith(`${clone.worktreeRoot}/`)) {
      continue;
    }
    const seen = latest.get(attempt.worktreePath);
    if (seen === undefined || attempt.createdAtIso > seen.createdAtIso || (attempt.createdAtIso === seen.createdAtIso && attempt.id > seen.id)) {
      latest.set(attempt.worktreePath, attempt);
    }
  }
  return new Map([...latest].filter(([, attempt]) => attempt.laneFolder?.form === 'own'));
}

/** What the clone keeps for its lanes, matched with the records. `folders` are paths to recognise without a record. */
export async function keptOwnLanes<Port extends LaneBaseListPort>(
  port: Port,
  clone: OwnLaneClone,
  records: ReadonlyMap<string, AttemptRecord>,
  folders: readonly string[],
  call: <T>(work: () => Promise<T>) => Promise<T>,
): Promise<KeptOwnLanes<Port> | { readonly kind: 'unknown'; readonly reason: string }> {
  const { clonePath, worktreeRoot, repositoryAddress, recordedHost } = clone;
  if (typeof repositoryAddress !== 'string') {
    return { kind: 'unknown', reason: 'record-malformed' };
  }
  let listed: Awaited<ReturnType<LaneBaseListPort['listLaneBases']>>;
  try {
    const worktreePaths = [...new Set([...records.keys(), ...folders])];
    listed = await call(() => port.listLaneBases({ clonePath, repositoryAddress, recordedHost, worktreePaths }));
  } catch {
    return { kind: 'unknown', reason: 'unknown:lane-bases' };
  }
  if (listed.outcome !== 'listed') {
    return { kind: 'unknown', reason: ownLaneReason(listed) };
  }
  const lanes: KeptOwnLane<Port>[] = [];
  const unrecorded: { readonly branchName: string; readonly worktreePath: string | null }[] = [];
  for (const { branchName, worktreePath } of listed.bases) {
    const attempt = worktreePath === null ? undefined : records.get(worktreePath);
    const own = attempt === undefined ? null : ownLaneOf(attempt, port, { clonePath, worktreeRoot, branchName, repositoryAddress, recordedHost });
    if (attempt === undefined || own?.kind !== 'own') {
      unrecorded.push({ branchName, worktreePath });
    } else {
      lanes.push({ attempt, branchName, lane: own.lane });
    }
  }
  return { kind: 'listed', lanes, unrecorded };
}
