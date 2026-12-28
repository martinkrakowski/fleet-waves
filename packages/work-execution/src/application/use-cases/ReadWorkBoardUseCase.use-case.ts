// Implemented for lane WB6 (the work board read; work-board plan §3.7, §3.9, §4).
/**
 * ReadWorkBoardUseCase: the `/board` read model. It validates the plain
 * request (clock, since, policy, slot budget), gathers every board source
 * through `gatherBoardFacts`, derives the board with the domain's
 * `deriveWorkBoard` and unwraps the result: a failed derivation is a typed
 * refusal, never a throw. Reading writes nothing; the dependencies accept no
 * forge reader, so no forge transport can ever be invoked.
 *
 * Every value crossing a port is untrusted: the request is read through
 * `readPlainRecordWithOptionalKeys`, so a null, array, primitive, extra-key
 * or throwing-getter request is refused without a property ever being
 * invoked twice. No `console.*` logging anywhere.
 */

import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { readPlainRecordWithOptionalKeys } from '../../domain/plain-record-reads.js';
import { deriveWorkBoard, type WorkBoard } from '../../domain/work-board.js';
import { DEFAULT_BOARD_POLICY, type BoardPolicy } from '../../domain/work-board-facts.js';
import type { ReadWorkBoardPort, ReadWorkBoardRefusalCode, ReadWorkBoardRequest, ReadWorkBoardResult } from '../ports/in/ReadWorkBoardPort.in-port.js';
import { gatherBoardFacts, type GatherBoardFactsDependencies } from './gather-board-facts.js';

export interface ReadWorkBoardDependencies extends GatherBoardFactsDependencies {
  /** Overrides the clock; a broken or non-canonical clock is a `clock` refusal. */
  readonly nowIso?: () => string;
}

/** The request's own optional keys; anything else is refused. */
const REQUEST_KEYS = ['nowIso', 'sinceIso', 'policy', 'slotBudget', 'projectId'] as const;
const POLICY_KEYS = ['forgeStaleMinutes', 'declarationTtlMinutes', 'doneWindowDays'] as const;

function refused(code: ReadWorkBoardRefusalCode, reason: string): ReadWorkBoardResult {
  return { outcome: 'refused', code, reason };
}

function isPositiveFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 1;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Narrows a derived board to one project. It runs after derivation, so wait
 * guards, `sources`, `complete` and every `notRead` stay installation-wide and
 * honest. `columns.done.hiddenByWindow` also stays installation-wide: it counts
 * other projects' hidden merges and cannot be recomputed from the board.
 * Nothing that cannot be attributed is hidden: owner entries and unlinked
 * merges with a null `projectId` are kept, so a project board can show
 * questions from other projects (a deliberate over-inclusion). An owner entry
 * of another project is kept when it gates a kept lane and dropped when it
 * only names a filtered lane. `gatesLanes` / `namesLanes` are not rewritten
 * and may name filtered lane keys.
 */
function filterBoardByProject(board: WorkBoard, projectId: string): WorkBoard {
  const lanes = board.lanes.filter((lane) => lane.projectId === projectId);
  const keptKeys = new Set(lanes.map((lane) => lane.key));
  const ownerItems = board.ownerItems.filter(
    (entry) => entry.projectId === projectId || entry.projectId === null || entry.gatesLanes.some((key) => keptKeys.has(key)),
  );
  const keptOwnerIds = new Set(ownerItems.map((entry) => `${entry.origin}:${entry.id}`));
  return {
    ...board,
    lanes,
    ownerItems,
    columns: {
      done: {
        ...board.columns.done,
        entries: board.columns.done.entries.filter((entry) =>
          entry.kind === 'lane' ? keptKeys.has(entry.key) : entry.projectId === projectId || entry.projectId === null,
        ),
      },
      waiting: {
        ...board.columns.waiting,
        entries: board.columns.waiting.entries.filter((entry) =>
          entry.kind === 'lane' ? keptKeys.has(entry.key) : keptOwnerIds.has(`${entry.origin}:${entry.id}`),
        ),
      },
      inFlight: { ...board.columns.inFlight, keys: board.columns.inFlight.keys.filter((key) => keptKeys.has(key)) },
      queued: { ...board.columns.queued, keys: board.columns.queued.keys.filter((key) => keptKeys.has(key)) },
    },
  };
}

export class ReadWorkBoardUseCase implements ReadWorkBoardPort {
  constructor(private readonly deps?: ReadWorkBoardDependencies) {}

  async execute(input?: unknown): Promise<ReadWorkBoardResult> {
    return this.readWorkBoard(input as ReadWorkBoardRequest | undefined);
  }

  async readWorkBoard(request?: ReadWorkBoardRequest): Promise<ReadWorkBoardResult> {
    if (!this.deps) {
      return refused('unreadable-facts', 'work board dependencies are not configured');
    }

    let nowIso: string | null = null;
    let sinceIso: string | null = null;
    let policy: BoardPolicy | null = null;
    let slotBudget: number | null = null;
    let projectId: string | null = null;

    if (request !== undefined) {
      // One snapshot read: no property on the request is ever read again, so
      // a throwing getter runs at most once and a proxy shape is refused.
      const snapshot = readPlainRecordWithOptionalKeys(request, [], [...REQUEST_KEYS]);
      if (snapshot === null) {
        return refused('invalid-request', 'the request is not a plain record with only board-read keys');
      }
      if (Object.hasOwn(snapshot, 'nowIso')) {
        if (snapshot.nowIso === undefined || typeof snapshot.nowIso !== 'string' || !isCanonicalIso(snapshot.nowIso)) {
          return snapshot.nowIso === undefined
            ? refused('invalid-request', 'the request is not a plain record with only board-read keys')
            : refused('clock', 'nowIso is not a valid ISO instant');
        }
        nowIso = snapshot.nowIso;
      }
      if (Object.hasOwn(snapshot, 'sinceIso')) {
        if (snapshot.sinceIso === undefined) {
          return refused('invalid-request', 'the request is not a plain record with only board-read keys');
        }
        if (snapshot.sinceIso !== null && (typeof snapshot.sinceIso !== 'string' || !isCanonicalIso(snapshot.sinceIso))) {
          return refused('invalid-request', 'sinceIso is not a valid ISO instant');
        }
        sinceIso = snapshot.sinceIso;
      }
      if (Object.hasOwn(snapshot, 'policy')) {
        if (snapshot.policy === undefined) {
          return refused('invalid-request', 'the request is not a plain record with only board-read keys');
        }
        const validated = boardPolicyWithOverrides(snapshot.policy, DEFAULT_BOARD_POLICY);
        if (validated === null) {
          return refused('invalid-policy', 'board policy is invalid');
        }
        policy = validated;
      }
      if (Object.hasOwn(snapshot, 'slotBudget')) {
        if (snapshot.slotBudget === undefined) {
          return refused('invalid-request', 'the request is not a plain record with only board-read keys');
        }
        if (snapshot.slotBudget === null) {
          slotBudget = null;
        } else if (!isNonNegativeInteger(snapshot.slotBudget)) {
          return refused('invalid-request', 'slotBudget is not null or a non-negative integer');
        } else {
          slotBudget = snapshot.slotBudget;
        }
      }
      if (Object.hasOwn(snapshot, 'projectId')) {
        if (snapshot.projectId === undefined) {
          return refused('invalid-request', 'the request is not a plain record with only board-read keys');
        }
        if (typeof snapshot.projectId !== 'string' || snapshot.projectId.trim().length === 0) {
          return refused('invalid-request', 'projectId is not a non-empty string');
        }
        projectId = snapshot.projectId;
      }
    }

    if (nowIso === null) {
      nowIso = this.readNowIso();
      if (nowIso === null) {
        return refused('clock', 'nowIso is not a valid ISO instant');
      }
    }
    const effectivePolicy = policy ?? DEFAULT_BOARD_POLICY;

    const facts = await gatherBoardFacts(this.deps, { nowIso, slotBudget });
    const derived = deriveWorkBoard(facts, nowIso, effectivePolicy, { sinceIso });
    if (!derived.ok) {
      switch (derived.reason) {
        case 'invalid-now':
          return refused('clock', 'nowIso is not a valid ISO instant');
        case 'invalid-since':
          return refused('invalid-request', 'sinceIso is not a valid ISO instant');
        case 'invalid-policy':
          return refused('invalid-policy', 'board policy is invalid');
        default:
          return refused('unreadable-facts', 'work board facts could not be derived');
      }
    }
    return { outcome: 'read', board: projectId === null ? derived.board : filterBoardByProject(derived.board, projectId) };
  }

  /** The injected clock; a throwing or invalid clock is the caller's `clock` refusal. */
  private readNowIso(): string | null {
    const clock = this.deps?.nowIso;
    if (typeof clock === 'function') {
      try {
        const value: unknown = clock();
        if (typeof value === 'string' && isCanonicalIso(value)) {
          return value;
        }
      } catch {
        // A throwing clock is the same typed `clock` refusal as an invalid instant.
      }
      return null;
    }
    return new Date().toISOString();
  }
}

/**
 * The one policy override check shared by the board read and the lane read:
 * each given threshold must be a positive finite integer, and every missing
 * field comes from `base`. The snapshot was already taken by the request
 * reader, so the values here are plain data, never a getter.
 */
export function boardPolicyWithOverrides(value: unknown, base: BoardPolicy): BoardPolicy | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const snapshot = readPlainRecordWithOptionalKeys(value, [], [...POLICY_KEYS]);
  if (snapshot === null) {
    return null;
  }
  const resolved: { -readonly [K in keyof BoardPolicy]: BoardPolicy[K] } = { ...base };
  for (const key of POLICY_KEYS) {
    if (!Object.hasOwn(snapshot, key)) {
      continue;
    }
    if (snapshot[key] === undefined || !isPositiveFiniteInteger(snapshot[key])) {
      return null;
    }
    resolved[key] = snapshot[key];
  }
  return resolved;
}
