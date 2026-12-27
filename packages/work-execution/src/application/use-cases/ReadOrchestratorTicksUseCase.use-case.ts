/**
 * ReadOrchestratorTicksUseCase: read-only view of the orchestrator tick
 * journal. The raw query is decoded once, at this boundary, through one
 * `createCodec` schema; every later read uses the decoded value. No query
 * lists the newest summaries without reasoning; `?id=tick-<ULID>` returns one
 * tick with its redacted reasoning. It never writes and never throws.
 */

import {
  createCodec,
  LANE_DIFF_SECRET_PATTERNS,
  type Codec,
  type InferSchema,
  type IsProxy,
  type RootCodecSchema,
} from '@fleet/shared';

import type {
  OrchestratorTickActionRecord,
  OrchestratorTickJournalPort,
  OrchestratorTickOutcome,
  OrchestratorTickRecord,
} from '../ports/out/OrchestratorTickJournalPort.out-port.js';
import type { OrchestratorProposal } from '../../domain/orchestrator-proposal.js';
import type { OrchestratorVerdict } from '../../domain/orchestrator-policy.js';
import type { OrchestratorModelUsage } from '../ports/out/OrchestratorModelPort.out-port.js';

export const DEFAULT_TICK_LIMIT = 50;
export const MAX_TICK_LIMIT = 100;
const MAX_ID_LENGTH = 31;
const MAX_LIMIT_LENGTH = 3;
const REDACTION_MARKER = '[withheld: credential-shaped text]';

/** The one query schema: bounded strings decoded before pattern matching. */
export const ORCHESTRATOR_TICKS_QUERY_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    id: {
      optional: {
        kind: 'string',
        maxLength: MAX_ID_LENGTH,
        pattern: '^tick-[0-9A-Z]{26}$',
      },
    },
    limit: {
      optional: {
        kind: 'string',
        maxLength: MAX_LIMIT_LENGTH,
        pattern: '^([1-9][0-9]?|100)$',
      },
    },
  },
} as const satisfies RootCodecSchema;

export function createOrchestratorTicksQueryCodec(
  isProxy: IsProxy,
): Codec<InferSchema<typeof ORCHESTRATOR_TICKS_QUERY_SCHEMA>> {
  return createCodec('work-execution.orchestrator-ticks.query', ORCHESTRATOR_TICKS_QUERY_SCHEMA, {
    isProxy,
  });
}

// Parsed HTTP text carries no accessor and no trap, so the default codec needs
// no proxy detector; a composition root with a detector supplies its own.
export const ORCHESTRATOR_TICKS_QUERY_CODEC = createOrchestratorTicksQueryCodec(() => false);

const REDACTION_PATTERNS: readonly RegExp[] = LANE_DIFF_SECRET_PATTERNS.map((pattern) =>
  new RegExp(
    pattern.regex.source,
    pattern.regex.flags.includes('g') ? pattern.regex.flags : `${pattern.regex.flags}g`,
  ),
);

export interface OrchestratorTickSummary {
  readonly tickId: string;
  readonly startedAt: string;
  readonly modeConfigured: 'shadow' | 'act';
  readonly modeApplied: 'shadow' | 'act';
  readonly outcome: OrchestratorTickOutcome;
  readonly snapshotHash: string;
  readonly snapshotBytes: number;
  readonly seatId: string | null;
  readonly appliedFor: string | null;
}

export interface OrchestratorTickDetail {
  readonly tickId: string;
  readonly startedAt: string;
  readonly modeConfigured: 'shadow' | 'act';
  readonly modeApplied: 'shadow' | 'act';
  readonly snapshotHash: string;
  readonly snapshotBytes: number;
  readonly seatId: string | null;
  readonly outcome: OrchestratorTickOutcome;
  readonly reasoning: string;
  readonly proposals: readonly OrchestratorProposal[];
  readonly verdicts: readonly OrchestratorVerdict[];
  readonly actions: readonly OrchestratorTickActionRecord[];
  readonly usage: OrchestratorModelUsage | null;
  readonly appliedFor: string | null;
}

/**
 * `complete` is false when the journal read passed over an unfinished line, as
 * a stopped append leaves one: a record may then be missing from the answer, or
 * a found tick may have a later record. `absent` and `unknown` read no journal
 * to the end and make no statement.
 */
export type ReadOrchestratorTicksResult =
  | { readonly outcome: 'ok'; readonly kind: 'list'; readonly summaries: readonly OrchestratorTickSummary[]; readonly complete: boolean }
  | { readonly outcome: 'ok'; readonly kind: 'tick'; readonly tick: OrchestratorTickDetail; readonly complete: boolean }
  | { readonly outcome: 'not-found'; readonly complete: boolean }
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'unknown'; readonly reason: 'invalid-request' | 'io' };

export type OrchestratorTickReadJournal = Pick<
  OrchestratorTickJournalPort,
  'listWithDiagnostics' | 'getWithDiagnostics'
>;

export interface ReadOrchestratorTicksDependencies {
  readonly journal: OrchestratorTickReadJournal | null;
  readonly isProxy?: IsProxy;
}

function redactReasoning(reasoning: string): string {
  let redacted = reasoning;
  for (const pattern of REDACTION_PATTERNS) {
    redacted = redacted.replace(pattern, REDACTION_MARKER);
  }
  return redacted;
}

function summaryOf(record: OrchestratorTickRecord): OrchestratorTickSummary {
  return {
    tickId: record.tickId,
    startedAt: record.startedAt,
    modeConfigured: record.modeConfigured,
    modeApplied: record.modeApplied,
    outcome: record.outcome,
    snapshotHash: record.snapshotHash,
    snapshotBytes: record.snapshotBytes,
    seatId: record.seatId,
    appliedFor: record.appliedFor,
  };
}

function detailOf(record: OrchestratorTickRecord): OrchestratorTickDetail {
  return {
    tickId: record.tickId,
    startedAt: record.startedAt,
    modeConfigured: record.modeConfigured,
    modeApplied: record.modeApplied,
    snapshotHash: record.snapshotHash,
    snapshotBytes: record.snapshotBytes,
    seatId: record.seatId,
    outcome: record.outcome,
    reasoning: redactReasoning(record.reasoning),
    proposals: record.proposals,
    verdicts: record.verdicts,
    actions: record.actions,
    usage: record.usage,
    appliedFor: record.appliedFor,
  };
}

export class ReadOrchestratorTicksUseCase {
  private readonly codec: Codec<InferSchema<typeof ORCHESTRATOR_TICKS_QUERY_SCHEMA>>;

  constructor(private readonly deps?: ReadOrchestratorTicksDependencies) {
    this.codec = deps?.isProxy
      ? createOrchestratorTicksQueryCodec(deps.isProxy)
      : ORCHESTRATOR_TICKS_QUERY_CODEC;
  }

  async execute(input?: unknown): Promise<ReadOrchestratorTicksResult> {
    const decoded = this.codec.decode(input === undefined ? {} : input);
    if (!decoded.ok) {
      return { outcome: 'unknown', reason: 'invalid-request' };
    }
    const query = decoded.value;
    if (query.id !== undefined && query.limit !== undefined) {
      return { outcome: 'unknown', reason: 'invalid-request' };
    }
    const journal = this.deps?.journal;
    if (journal === undefined || journal === null) {
      return { outcome: 'absent' };
    }
    try {
      if (query.id !== undefined) {
        const { record, skippedMalformedLines } = await journal.getWithDiagnostics(query.id);
        const complete = skippedMalformedLines === 0;
        if (record === null) {
          return { outcome: 'not-found', complete };
        }
        return { outcome: 'ok', kind: 'tick', tick: detailOf(record), complete };
      }
      const limit = query.limit === undefined ? DEFAULT_TICK_LIMIT : Number(query.limit);
      const { records, skippedMalformedLines } = await journal.listWithDiagnostics({ limit });
      return {
        outcome: 'ok',
        kind: 'list',
        summaries: records.map(summaryOf),
        complete: skippedMalformedLines === 0,
      };
    } catch {
      return { outcome: 'unknown', reason: 'io' };
    }
  }
}
