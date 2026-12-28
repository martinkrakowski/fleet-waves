/**
 * ReadBoardLaneUseCase: the single-lane waits-for read model shared by the
 * API, CLI and TUI. It validates the plain request, gathers every board
 * source through `gatherBoardFacts`, derives the board with the domain's
 * `deriveWorkBoard`, resolves the one reference against the derived cards and
 * the gathered plans, and unwraps the domain's `deriveLaneWaits`: a failed
 * derivation is a typed refusal, never a throw. Reading writes nothing; the
 * dependencies accept no forge reader, so no forge transport can ever be
 * invoked.
 *
 * Every value crossing a port is untrusted: the request is read once through
 * `snapshotPlainData`, so a null, array, primitive, extra-key, accessor or
 * Proxy request is refused without a single Proxy trap or getter running and
 * without any property ever being read twice. The reference is bounded by
 * UTF-8 bytes before it is split, and no refusal ever echoes it. A candidate
 * list carries only stored ids that pass the id rule, so a corrupt stored
 * project id (a host path) never reaches a refusal. The installation's slot
 * budget is taken from the request exactly as the board read takes it, so
 * this lane view and the full board keep one capacity guard; per-request
 * policy overrides use the board read's one policy check. No `console.*`
 * logging anywhere.
 */

import { ID_TOKEN_PATTERN } from '../../domain/held-work-order.js';
import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { planTextError } from '../../domain/lane-plan-sidecar.js';
import { MAX_LANE_WAITS_ID_BYTES, MAX_LANE_WAITS_NODE_CAP, deriveLaneWaits } from '../../domain/lane-waits.js';
import {
  DEFAULT_BOARD_POLICY,
  WORK_BOARD_SCHEMA_VERSION,
  formatLaneRef,
  type BoardPolicy,
  type LaneRef,
} from '../../domain/work-board-facts.js';
import { deriveWorkBoard, resolveLaneAlias, type WorkBoard } from '../../domain/work-board.js';
import type {
  ReadBoardLanePort,
  ReadBoardLaneRefusalCode,
  ReadBoardLaneRequest,
  ReadBoardLaneResult,
} from '../ports/in/ReadBoardLanePort.in-port.js';
import type { IsProxy } from '@fleet/shared';
import { snapshotPlainData } from '@fleet/shared';
import { boardPolicyWithOverrides } from './ReadWorkBoardUseCase.use-case.js';
import { gatherBoardFacts, type GatherBoardFactsDependencies } from './gather-board-facts.js';

export interface ReadBoardLaneDependencies extends GatherBoardFactsDependencies {
  /** The trusted, side-effect-free Proxy detector for the request snapshot. */
  readonly isProxy: IsProxy;
  /** Overrides the board policy; the domain defaults apply when absent. */
  readonly policy?: BoardPolicy;
}

/** The request's own keys; `ref` and `nowIso` are required, the rest optional. */
const REQUEST_KEYS = ['ref', 'nowIso', 'sinceIso', 'nodeCap', 'slotBudget', 'policy'] as const;
const REQUIRED_REQUEST_KEYS: readonly string[] = ['ref', 'nowIso'];

/**
 * The longest valid full plan reference in UTF-8 bytes: a project id of at
 * most 128, a plan id of at most 128, a lane id of at most 64 and two
 * slashes. One id's own bound is the domain's; this bound covers the whole
 * reference, so a valid lane is never refused here.
 */
const MAX_LANE_REF_BYTES = 128 + 128 + 64 + 2;

const ENCODER = new TextEncoder();

function refused(code: ReadBoardLaneRefusalCode, reason: string, candidates?: readonly string[]): ReadBoardLaneResult {
  return candidates === undefined ? { outcome: 'refused', code, reason } : { outcome: 'refused', code, reason, candidates };
}

function notFound(board: WorkBoard): ReadBoardLaneResult {
  return { outcome: 'not-found', code: 'lane-not-on-board', readAtIso: board.readAtIso, sources: board.sources };
}

function isCanonicalInstant(value: unknown): value is string {
  return typeof value === 'string' && isCanonicalIso(value);
}

function isValidNodeCap(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_LANE_WAITS_NODE_CAP
  );
}

/** The installation's slot budget: a non-negative integer, like the board read takes it. */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** One plan reference id: non-empty plain text, bounded UTF-8, no whitespace, no `..`. */
function isValidRefId(segment: string): boolean {
  return (
    planTextError('ref', segment, MAX_LANE_WAITS_ID_BYTES) === null && !/\s/.test(segment) && !segment.includes('..')
  );
}

/**
 * A work order id as registration derives it: bounded plain text without a
 * path separator or whitespace. Two dots inside the id are allowed because
 * `ID_TOKEN_PATTERN` already allows them, so every work-order card on the
 * board is readable through its `wo:` reference.
 */
function isWorkOrderRefId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    ID_TOKEN_PATTERN.test(id) &&
    planTextError('ref', id, MAX_LANE_WAITS_ID_BYTES) === null &&
    !/\s/.test(id)
  );
}

/**
 * One STORED id that may be echoed back: plain text, bounded, no whitespace,
 * no `..` and no path separator. A stored id that fails is never echoed, so a
 * corrupt project id (a host path, a traversing id) can never reach a
 * refusal's candidate list.
 */
function isEchoableId(value: unknown): value is string {
  return typeof value === 'string' && isValidRefId(value) && !value.includes('/');
}

/**
 * The full reference of a card, when every stored id in it may be echoed;
 * null otherwise. The reference is rebuilt from the ids, never from a stored
 * string, so an id carrying a separator cannot forge another reference.
 */
function echoableRef(ref: LaneRef): string | null {
  if (ref.kind === 'work-order') {
    return isWorkOrderRefId(ref.workOrderId) ? 'wo:' + ref.workOrderId : null;
  }
  if (!isEchoableId(ref.projectId) || !isEchoableId(ref.planId) || !isEchoableId(ref.laneId)) {
    return null;
  }
  return formatLaneRef(ref);
}

/** Code-unit order: the same on every host, whatever its locale. */
function byCodeUnit(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

interface ParsedRef {
  readonly kind: 'work-order' | 'plan';
  /** The work-order card key (`wo:<id>`), when the reference is one. */
  readonly workOrderKey?: string;
  /** The slash-separated segments, when the reference is a plan reference. */
  readonly segments?: readonly string[];
}

/**
 * Bounds and splits the reference: over-long, empty or whitespace-bearing
 * references, and plan segments containing `..`, are malformed before any
 * read. A `wo:` reference carries one work order id (which may contain `..`,
 * never a path separator) and keeps its whole text as the card key; anything
 * else splits on slashes into one (label), two (plan and label) or three
 * (project, plan and lane) segments, each a valid id.
 */
function parseRef(ref: string): ParsedRef | null {
  if (ENCODER.encode(ref).byteLength > MAX_LANE_REF_BYTES) {
    return null;
  }
  if (ref.startsWith('wo:')) {
    if (!isWorkOrderRefId(ref.slice(3))) {
      return null;
    }
    return { kind: 'work-order', workOrderKey: ref };
  }
  const segments = ref.split('/');
  if (segments.length > 3) {
    return null;
  }
  for (const segment of segments) {
    if (!isValidRefId(segment)) {
      return null;
    }
  }
  return { kind: 'plan', segments };
}

/**
 * The sorted full references of the cards a short label or plan-and-label
 * names. A card whose stored ids may not be echoed is left out: the refusal
 * never carries a stored id that failed the id rule.
 */
function shortLabelCandidates(board: WorkBoard, segments: readonly string[]): string[] {
  const matching = board.lanes.filter((card) =>
    segments.length === 1
      ? card.label === segments[0]
      : card.planId === segments[0] && card.label === segments[1],
  );
  const refs: string[] = [];
  for (const card of matching) {
    const ref = echoableRef(card.ref);
    if (ref !== null) refs.push(ref);
  }
  return refs.sort(byCodeUnit);
}

/**
 * Resolves a three-segment reference through the gathered plans using the
 * shared lane-alias rule: a direct lane id wins, a former id held by exactly
 * one lane resolves through its alias, and a former id held by more than one
 * lane is ambiguous (echoable refs only, in code-unit order).
 */
function resolvePlanSegments(
  plans: ReadonlyArray<{ projectId: string; planId: string; lanes: ReadonlyArray<{ laneId: string; aliases: readonly string[] }> }>,
  projectId: string,
  planId: string,
  laneId: string,
): { resolved: string | null; ambiguous: string[] | null } {
  const matching = plans.filter((plan) => plan.projectId === projectId && plan.planId === planId);
  if (matching.length === 0) {
    return { resolved: null, ambiguous: null };
  }
  const found = resolveLaneAlias(matching.flatMap((plan) => [...plan.lanes]), laneId);
  if (found.outcome === 'resolved') {
    return { resolved: found.lane.laneId, ambiguous: null };
  }
  if (found.outcome === 'ambiguous') {
    const ambiguous: string[] = [];
    for (const lane of found.lanes) {
      const ref = echoableRef({ kind: 'plan', projectId, planId, laneId: lane.laneId });
      if (ref !== null) ambiguous.push(ref);
    }
    ambiguous.sort(byCodeUnit);
    return { resolved: null, ambiguous };
  }
  return { resolved: null, ambiguous: null };
}

/**
 * Resolves a three-segment reference to the lane id the board holds. The
 * gathered plans answer the alias questions; the derived board answers the
 * rest, because a work order's own plan reference creates the card even when
 * the plan was never imported or the plans store could not be read.
 */
function resolvePlanRef(
  board: WorkBoard,
  plans: ReadonlyArray<{ projectId: string; planId: string; lanes: ReadonlyArray<{ laneId: string; aliases: readonly string[] }> }>,
  projectId: string,
  planId: string,
  laneId: string,
): { resolved: string | null; ambiguous: string[] | null } {
  const throughPlans = resolvePlanSegments(plans, projectId, planId, laneId);
  if (throughPlans.ambiguous !== null || throughPlans.resolved !== null) {
    return throughPlans;
  }
  const onBoard = board.lanes.some(
    (card) =>
      card.ref.kind === 'plan' &&
      card.ref.projectId === projectId &&
      card.ref.planId === planId &&
      card.ref.laneId === laneId,
  );
  return { resolved: onBoard ? laneId : null, ambiguous: null };
}

export class ReadBoardLaneUseCase implements ReadBoardLanePort {
  constructor(private readonly deps?: ReadBoardLaneDependencies) {}

  async execute(input?: unknown): Promise<ReadBoardLaneResult> {
    return this.readBoardLane(input as ReadBoardLaneRequest | undefined);
  }

  async readBoardLane(request?: ReadBoardLaneRequest): Promise<ReadBoardLaneResult> {
    if (!this.deps) {
      const error = new Error('Not implemented: ReadBoardLaneUseCase');
      error.name = 'NotImplementedError';
      throw error;
    }

    // One snapshot read: no property on the request is ever read again, so a
    // throwing getter runs at most once and a Proxy is refused by the trusted
    // detector without a trap running.
    const snapshot = snapshotPlainData(request, this.deps.isProxy);
    if (!snapshot.ok || snapshot.value === null || typeof snapshot.value !== 'object' || Array.isArray(snapshot.value)) {
      return refused('invalid-request', 'the request is not a plain record with only lane-read keys');
    }
    const record = snapshot.value as Record<string, unknown>;
    const keys = Object.keys(record);
    for (const key of keys) {
      if (!(REQUEST_KEYS as readonly string[]).includes(key)) {
        return refused('invalid-request', 'the request is not a plain record with only lane-read keys');
      }
    }
    for (const key of REQUIRED_REQUEST_KEYS) {
      if (!Object.hasOwn(record, key)) {
        return refused('invalid-request', 'the request is not a plain record with only lane-read keys');
      }
    }
    const ref = record.ref;
    if (typeof ref !== 'string') {
      return refused('invalid-request', 'ref is not a string');
    }
    if (!isCanonicalInstant(record.nowIso)) {
      return refused('invalid-request', 'nowIso is not a valid ISO instant');
    }
    const nowIso = record.nowIso;
    let sinceIso: string | null | undefined;
    if (Object.hasOwn(record, 'sinceIso')) {
      const value = record.sinceIso;
      if (value === undefined) {
        return refused('invalid-request', 'the request is not a plain record with only lane-read keys');
      }
      if (value !== null && !isCanonicalInstant(value)) {
        return refused('invalid-request', 'sinceIso is not a valid ISO instant');
      }
      sinceIso = value;
    }
    let nodeCap: number | undefined;
    if (Object.hasOwn(record, 'nodeCap')) {
      const value = record.nodeCap;
      if (value === undefined) {
        return refused('invalid-request', 'the request is not a plain record with only lane-read keys');
      }
      if (!isValidNodeCap(value)) {
        return refused('invalid-request', 'nodeCap is not a positive integer within the node cap');
      }
      nodeCap = value;
    }
    // The installation's slot budget, taken exactly as the board read takes
    // it: absent and null both mean "not read", so an unconfigured
    // installation reads the same in this lane view and in the full board.
    let slotBudget: number | null = null;
    if (Object.hasOwn(record, 'slotBudget')) {
      const value = record.slotBudget;
      if (value === undefined) {
        return refused('invalid-request', 'the request is not a plain record with only lane-read keys');
      }
      if (value === null) {
        slotBudget = null;
      } else if (!isNonNegativeInteger(value)) {
        return refused('invalid-request', 'slotBudget is not null or a non-negative integer');
      } else {
        slotBudget = value;
      }
    }
    let policy: BoardPolicy = this.deps.policy ?? DEFAULT_BOARD_POLICY;
    if (Object.hasOwn(record, 'policy')) {
      const overrides = boardPolicyWithOverrides(record.policy, policy);
      if (overrides === null) {
        return refused('invalid-request', 'board policy is invalid');
      }
      policy = overrides;
    }

    // The reference is bounded and split before any read; a malformed
    // reference is refused without echoing it.
    const parsed = parseRef(ref);
    if (parsed === null) {
      return refused('malformed-ref', 'ref is not a well-formed lane reference');
    }

    const facts = await gatherBoardFacts(this.deps, { nowIso, slotBudget });
    const derived = deriveWorkBoard(facts, nowIso, policy, { sinceIso: sinceIso ?? null });
    if (!derived.ok) {
      switch (derived.reason) {
        case 'invalid-now':
          return refused('invalid-request', 'nowIso is not a valid ISO instant');
        case 'invalid-since':
          return refused('invalid-request', 'sinceIso is not a valid ISO instant');
        case 'invalid-policy': {
          if (Object.hasOwn(record, 'policy')) {
            return refused('invalid-request', 'board policy is invalid');
          }
          return refused('invalid-board', 'the board could not be derived');
        }
        default:
          return refused('invalid-board', 'the board could not be derived');
      }
    }
    const board = derived.board;

    let laneRef: LaneRef;
    if (parsed.kind === 'work-order') {
      const card = board.lanes.find((entry) => entry.key === parsed.workOrderKey);
      if (card === undefined) {
        return notFound(board);
      }
      laneRef = card.ref;
    } else {
      const segments = parsed.segments as readonly string[];
      if (segments.length < 3) {
        return refused('short-label-ref', 'ref is a short label; use a full lane reference', shortLabelCandidates(board, segments));
      }
      const resolved = resolvePlanRef(board, facts.plans, segments[0], segments[1], segments[2]);
      if (resolved.ambiguous !== null) {
        return refused('ambiguous-ref', 'ref is a former lane id held by more than one lane', resolved.ambiguous);
      }
      if (resolved.resolved === null) {
        return notFound(board);
      }
      laneRef = { kind: 'plan', projectId: segments[0], planId: segments[1], laneId: resolved.resolved };
    }

    const waitsOptions: { nodeCap?: number; plans: typeof facts.plans } = { plans: facts.plans };
    if (nodeCap !== undefined) {
      waitsOptions.nodeCap = nodeCap;
    }
    const waits = deriveLaneWaits(board, laneRef, waitsOptions);
    if (waits.ok) {
      return {
        outcome: 'read',
        boardLane: {
          schemaVersion: WORK_BOARD_SCHEMA_VERSION,
          card: waits.card,
          lane: waits.lane,
          waits: waits.waits,
          noWaits: waits.noWaits,
          unblocks: waits.unblocks,
          readAtIso: waits.readAtIso,
          sources: waits.sources,
        },
      };
    }
    // The lane is not on the derived board: an absent lane, never a broken one.
    if (waits.reason === 'lane-not-on-board') {
      return notFound(board);
    }
    // `invalid-ref` here can only name a damaged stored field such as
    // `projectId` or `card.ref`: the caller's reference already passed
    // `parseRef`, so this is a broken board, not a malformed caller ref.
    return refused('invalid-board', 'the lane waits could not be derived');
  }
}
