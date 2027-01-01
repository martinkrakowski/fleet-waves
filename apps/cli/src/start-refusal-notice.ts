/**
 * The notice of a start that was refused for its brief: one open attention item per work order. The brief alone
 * decides. It is asked again with the checks of the start that need no host: refused there, the refusal is final and is
 * recorded; taken there, an older notice no longer holds and is closed. Anything else may pass and changes nothing.
 */

import {
  startAnswerNamesBrief,
  startBriefRefusal,
  startIncompleteReasonCode,
  type PrepareBriefPackageRequest,
  type StartLaneRunResult,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';

export const START_REFUSED_KIND = 'start-refused';

const ACTOR = 'conductor';

/**
 * A path outside the repository, in every form a refusal reason can carry it: `/srv/lanes/one` at the start of the
 * reason or after a delimiter, `//runner-a/private` with a second slash, `~/work/x` from the home folder,
 * `[/etc/hosts]` in brackets and `file:///home/op/x` as a file address, and `../escape`, which leaves the repository
 * and may name the host itself. The tilde belongs to the path and not to the delimiter, so `a~/b` names no path
 * outside the repository; a path inside the repository (`packages/a/b.ts`) and a web address (`https://example.com/a`)
 * name none either, and a notice keeps them. The second slash of a web address follows the name of its scheme
 * (`https:`), so it names no path outside the repository either.
 */
const PATH_OUTSIDE_THE_REPOSITORY =
  /(?:^|[\s"'`(=:,[\]])(?:~?\/[^\s/])|(?:^|[\s"'`(=:,[\]])(?<![\w.-]:)\/\/[^\s/]|file:\/\/\/?[^\s]|(?:^|[\s"'`(=:,[\]/])\.\.(?=$|[\s/\\])/iu;

const summaryOf = (reason: string): string =>
  `The start of this work order was refused for its brief: ${reason}. The same brief is refused again: start it with a corrected brief, or close the work order.`;

/** Why the brief itself is refused, null when it is not, undefined when that cannot be told without an active profile. */
async function briefRefusalOf(runtime: Pick<FleetCliRuntime, 'conductor'>, brief: PrepareBriefPackageRequest): Promise<string | null | undefined> {
  const profile = await runtime.conductor.profileRead.readProjectProfile(brief.projectId);
  return profile === null || profile.status === 'retired' ? undefined : startBriefRefusal(brief, profile);
}

/**
 * Records or closes the notice for one start result. Never throws and never changes the result: it answers `failed`
 * when the notice could not be read or written.
 */
export async function noteStartRefusal(
  runtime: Pick<FleetCliRuntime, 'conductor' | 'coordination'>,
  brief: PrepareBriefPackageRequest,
  result: StartLaneRunResult,
): Promise<'done' | 'failed'> {
  const { projectId, workOrderId } = brief;
  const { listAttentionItems, recordAttentionItem, clearAttentionItem } = runtime.coordination;
  const key = { projectId, kind: START_REFUSED_KIND, subject: { kind: 'work-order', ref: workOrderId } } as const;
  const namesBrief = startAnswerNamesBrief('reason' in result ? result.reason : undefined);
  try {
    const { items } = await listAttentionItems.listAttentionItems({ projectId, kind: START_REFUSED_KIND, state: 'open' });
    const open = items.find(({ item }) => item.subject.kind === 'work-order' && item.subject.ref === workOrderId)?.item;
    if (open === undefined && !namesBrief) return 'done';
    const reason = result.outcome === 'started' ? null : await briefRefusalOf(runtime, brief);
    if (reason === null && open !== undefined) {
      const cleared = await clearAttentionItem.clearAttentionItem({ ...key, action: 'resolve', reason: 'resolved' }, 'machine', ACTOR);
      return cleared.outcome === 'refused' ? 'failed' : 'done';
    }
    if (typeof reason !== 'string' || !namesBrief) return 'done';
    // The code alone stands in for a reason that names a path outside the repository or holds a text an item refuses.
    const code = startIncompleteReasonCode(reason) ?? reason;
    for (const text of new Set(PATH_OUTSIDE_THE_REPOSITORY.test(reason) ? [code] : [reason, code])) {
      const summary = summaryOf(text);
      if (open?.summary === summary) return 'done';
      const raised = await recordAttentionItem.recordAttentionItem({ ...key, workOrderId, summary }, ACTOR);
      if (raised.outcome !== 'refused') return 'done';
    }
    return 'failed';
  } catch {
    return 'failed';
  }
}
