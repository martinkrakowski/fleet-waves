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
import { deriveWorkBoard } from '../../domain/work-board.js';
import { DEFAULT_BOARD_POLICY, type BoardPolicy } from '../../domain/work-board-facts.js';
import type { ReadWorkBoardPort, ReadWorkBoardRefusalCode, ReadWorkBoardRequest, ReadWorkBoardResult } from '../ports/in/ReadWorkBoardPort.in-port.js';
import { gatherBoardFacts, type GatherBoardFactsDependencies } from './gather-board-facts.js';

export interface ReadWorkBoardDependencies extends GatherBoardFactsDependencies {
  /** Overrides the clock; a broken or non-canonical clock is a `clock` refusal. */
  readonly nowIso?: () => string;
}

/** The request's own optional keys; anything else is refused. */
const REQUEST_KEYS = ['nowIso', 'sinceIso', 'policy', 'slotBudget'] as const;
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
        const validated = validatePolicy(snapshot.policy);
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
    return { outcome: 'read', board: derived.board };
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
 * The policy overrides as plain data: each given threshold must be a
 * positive finite integer; the rest default from `DEFAULT_BOARD_POLICY`.
 * The snapshot was already taken by the request reader, so the values here
 * are plain data, never a getter.
 */
function validatePolicy(value: unknown): BoardPolicy | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const snapshot = readPlainRecordWithOptionalKeys(value, [], [...POLICY_KEYS]);
  if (snapshot === null) {
    return null;
  }
  const resolved: { -readonly [K in keyof BoardPolicy]: BoardPolicy[K] } = { ...DEFAULT_BOARD_POLICY };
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
