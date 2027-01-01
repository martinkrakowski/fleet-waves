/**
 * The notice of a start that was refused for its brief. One open attention item per work order names the reason; a
 * repeat with the same reason writes nothing, and the item is closed when a later start gets past the brief.
 */

import { finalStartRefusalReason, startIncompleteReasonCode, type StartLaneRunResult } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';

export const START_REFUSED_KIND = 'start-refused';

const ACTOR = 'conductor';

type Attention = Pick<FleetCliRuntime['coordination'], 'listAttentionItems' | 'recordAttentionItem' | 'clearAttentionItem'>;

const summaryOf = (reason: string): string =>
  `The start of this work order was refused for its brief: ${reason}. The same brief is refused again: start it with a corrected brief, or close the work order.`;

/** Whether the result shows that the brief passed the checks of the start. */
const passedBrief = (result: StartLaneRunResult): boolean =>
  result.outcome === 'started' || (result.outcome === 'no-capacity' && result.reason !== 'base-red');

/**
 * Records or closes the notice for one start result. Never throws and never changes the result: it answers `failed`
 * when the notice could not be written.
 */
export async function noteStartRefusal(
  attention: Attention,
  order: { readonly projectId: string; readonly workOrderId: string },
  result: StartLaneRunResult,
): Promise<'done' | 'failed'> {
  const { projectId, workOrderId } = order;
  const reason = finalStartRefusalReason(result.outcome, 'reason' in result ? result.reason : null);
  if (reason === null && !passedBrief(result)) return 'done';
  const subject = { kind: 'work-order', ref: workOrderId } as const;
  try {
    const { items } = await attention.listAttentionItems.listAttentionItems({ projectId, kind: START_REFUSED_KIND, state: 'open' });
    const open = items.find(({ item }) => item.subject.kind === subject.kind && item.subject.ref === workOrderId)?.item;
    if (reason === null) {
      if (open === undefined) return 'done';
      const request = { action: 'resolve', projectId, kind: START_REFUSED_KIND, subject, reason: 'resolved' } as const;
      const cleared = await attention.clearAttentionItem.clearAttentionItem(request, 'machine', ACTOR);
      return cleared.outcome === 'refused' ? 'failed' : 'done';
    }
    // The code alone is the second try: an item refuses a text it may not hold.
    for (const text of new Set([reason, startIncompleteReasonCode(reason) ?? reason])) {
      const summary = summaryOf(text);
      if (open?.summary === summary) return 'done';
      const body = { projectId, kind: START_REFUSED_KIND, subject, workOrderId, summary };
      const raised = await attention.recordAttentionItem.recordAttentionItem(body, ACTOR);
      if (raised.outcome !== 'refused') return 'done';
    }
    return 'failed';
  } catch {
    return 'failed';
  }
}
