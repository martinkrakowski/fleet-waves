/** The `attempt` command group of the CLI driver; its entries moved verbatim from the command table. */

import { AttemptRevisionConflictError, attemptUsageToSave, findLiveRunForAttempt, nextAttemptRevision, ownSessionRead, SeatPlan, unhealthySeatIdsFromCatalog } from '@fleet/work-execution';
import { join } from 'node:path';
import type { AttemptRecord, AttemptSeatOverrideRecord, CommandCompletionReceipt, PreviewSeatSelectionResult } from '@fleet/work-execution';
import { str, optStr, num, optNum, strArr, nested, enumOf, jsonStrArr, derivedV2Model, CliUsageError } from './payload.js';
import type { CommandHandler } from './payload.js';

type PreviewedSeat = Extract<PreviewSeatSelectionResult, { readonly outcome: 'selected' }>['seat'];

/** The plan seat behind a preview summary: the plan's own fields, without the billing labels. */
function planSeatOf({ id, model, tool, variant, agent, on }: PreviewedSeat) {
  return {
    id,
    model,
    ...(tool !== null ? { tool } : {}),
    ...(variant !== null ? { variant } : {}),
    ...(agent !== null ? { agent } : {}),
    ...(on !== undefined ? { on } : {}),
  };
}

export const attemptCommands: Readonly<Record<string, CommandHandler>> = {
    dispatch: async (p, rt) => {
      for (const field of [
        'model',
        'agent',
        'variant',
        'modelAssignment',
        'runnerPort',
        'remotePort',
        'runnerHost',
        'host',
      ]) {
        if (p[field] !== undefined) {
          throw new CliUsageError(
            `'${field}' is forbidden and must not be specified; the seat is determined by the frozen brief manifest`,
          );
        }
      }
      // D4: the CLI no longer accepts runner capability overrides —
      // requirements come from the brief only, so a supplied one is a usage
      // error (exit 2), never a weaker or stronger dispatch profile.
      if (p['requiredCapabilities'] !== undefined) {
        throw new CliUsageError(
          "'--requiredCapabilities' is forbidden; runner requirements come from the brief only",
        );
      }

      const attemptId = str(p, 'attemptId');
      const existing = await rt.execution.attemptRepository.findAttemptById(attemptId);
      const worktreePath = str(p, 'worktreePath');

      // Seat override from --seat-override and --override-reason
      let seatOverride = nested<AttemptSeatOverrideRecord>(p, 'seatOverride');
      const seatOverrideStr = optStr(p, 'seatOverride');
      if (!seatOverride && seatOverrideStr) {
        const colonIndex = seatOverrideStr.lastIndexOf(':');
        let model = seatOverrideStr;
        let variant: string | undefined;
        if (colonIndex !== -1 && colonIndex > seatOverrideStr.indexOf('/')) {
          model = seatOverrideStr.slice(0, colonIndex);
          variant = seatOverrideStr.slice(colonIndex + 1);
        }
        const reason = str(p, 'overrideReason');
        const setBy = str(p, 'overrideSetBy') || process.env.USER || 'operator';
        const expiresAtIso =
          optStr(p, 'overrideExpiresAt') ?? optStr(p, 'overrideExpiresAtIso') ?? '';
        const agent = optStr(p, 'overrideAgent');
        seatOverride = {
          model,
          ...(variant ? { variant } : {}),
          ...(agent ? { agent } : {}),
          reason,
          setBy,
          expiresAtIso,
        };
      } else if (seatOverride && !seatOverride.reason && optStr(p, 'overrideReason')) {
        seatOverride = { ...seatOverride, reason: str(p, 'overrideReason') };
      }

      const reviewerSeat =
        optStr(p, 'reviewerSeat') ??
        optStr(p, 'reviewerModel') ??
        existing?.reviewerSeat ??
        undefined;

      const briefPackagePath =
        str(p, 'briefPackagePath') ||
        (worktreePath === '' ? '' : join(worktreePath, '.lane', 'brief.md'));

      return rt.execution.dispatchAttempt.dispatchAttempt({
        attemptId,
        workOrderId: str(p, 'workOrderId') || existing?.workOrderId || '',
        worktreePath,
        briefPackagePath,
        briefDigest: str(p, 'briefDigest') || existing?.briefDigest || '',
        baseCommit: str(p, 'baseCommit') || existing?.baseCommit || '',
        stepLimit: num(p, 'stepLimit', 200),
        timeLimitSeconds: num(p, 'timeLimitSeconds', 3600),
        expectedArtifacts: strArr(p, 'expectedArtifacts'),
        nowIso: optStr(p, 'nowIso'),
        seatOverride,
        reviewerSeat,
        // H9a2: a v2 installation never defaults the seat tool; v1 and
        // absent installations keep the legacy opencode default.
        installationSchemaVersion: rt.installation?.schemaVersion,
      });
    },
    reconcile: async (p, rt) =>
      rt.execution.reconcileAttempt.reconcileAttempt({
        attemptId: str(p, 'attemptId'),
        nowIso: optStr(p, 'nowIso'),
      }),
    stop: async (p, rt) =>
      rt.execution.stopAttempt.stopAttempt({
        attemptId: str(p, 'attemptId'),
        gracePeriodSeconds: optNum(p, 'gracePeriodSeconds'),
        // A boundary timestamp lets the stop's authority event carry a valid
        // `atIso`; an absent one would report an audit gap without one.
        nowIso: optStr(p, 'nowIso') ?? new Date().toISOString(),
      }),
    collect: async (p, rt) => {
      const attemptId = str(p, 'attemptId');
      const attempt = await rt.execution.attemptRepository.findAttemptById(attemptId);
      if (attempt === null) {
        return { outcome: 'refused', reason: `Attempt not found: ${attemptId}` };
      }
      const receipt =
        nested<CommandCompletionReceipt>(p, 'completionReceipt') ?? attempt.completionReceipt;
      if (receipt === null || receipt === undefined) {
        return {
          outcome: 'refused',
          reason: 'Attempt has no recorded completion receipt; reconcile it first',
        };
      }
      return rt.execution.collectAttemptArtifacts.collectAttemptArtifacts({
        attemptId,
        workOrderId: str(p, 'workOrderId') || attempt.workOrderId,
        worktreePath: str(p, 'worktreePath') || attempt.worktreePath,
        baseCommit: str(p, 'baseCommit') || attempt.baseCommit,
        expectedArtifacts: strArr(p, 'expectedArtifacts'),
        completionReceipt: receipt,
      });
    },
    usage: async (p, rt) => {
      const attemptId = str(p, 'attemptId');
      const attempt = await rt.execution.attemptRepository.findAttemptById(attemptId);
      if (attempt === null) {
        return { outcome: 'refused', reason: `Attempt not found: ${attemptId}` };
      }
      const measureAndSave = async (base: AttemptRecord) => {
        const measured = ownSessionRead(await rt.execution.opencodeUsage.readUsage({ attempt: base }), base.sessionId);
        await rt.execution.attemptRepository.saveAttempt({
          ...base,
          // A failed read never replaces a measurement the record already holds.
          usage: attemptUsageToSave(base, base.sessionId, measured),
          updatedAtIso: new Date().toISOString(),
          revision: nextAttemptRevision(base),
        });
        return measured;
      };
      try {
        return await measureAndSave(attempt);
      } catch (error) {
        if (!(error instanceof AttemptRevisionConflictError)) {
          throw error;
        }
        // Re-read once and measure again from the fresh record, so an older
        // measurement (or another session's usage) never overwrites a newer one.
        const fresh = await rt.execution.attemptRepository.findAttemptById(attemptId);
        if (fresh === null) {
          return { outcome: 'refused', reason: `Attempt not found: ${attemptId}` };
        }
        return measureAndSave(fresh);
      }
    },
    fix: async (p, rt) => {
      const extra = p['unhealthySeatIds'] === undefined ? [] : jsonStrArr(p, 'unhealthySeatIds', 'attempt fix');
      const unhealthySeatIds = [...new Set([...unhealthySeatIdsFromCatalog(derivedV2Model(rt)), ...extra])];
      return rt.execution.prepareFixAttempt.prepareFixAttempt({
        fixAttemptId: str(p, 'fixAttemptId'),
        workOrderId: str(p, 'workOrderId'),
        priorAttemptId: str(p, 'priorAttemptId'),
        worktreePath: str(p, 'worktreePath'),
        baseCommit: str(p, 'baseCommit'),
        numberedFixes: strArr(p, 'numberedFixes'),
        nowIso: optStr(p, 'nowIso'),
        ...(unhealthySeatIds.length > 0 ? { unhealthySeatIds } : {}),
      });
    },
    'next-seat': async (p, rt) => {
      const attemptId = str(p, 'attemptId');
      const role = enumOf(p, 'role', ['fix', 'review'] as const, "attempt next-seat '--role'");
      let attempt;
      try {
        attempt = await rt.execution.readSeatAttempt(attemptId);
      } catch {
        return { outcome: 'refused', reason: 'store-unreadable' };
      }
      if (attempt === null) {
        return { outcome: 'refused', reason: 'Attempt not found: ' + attemptId };
      }
      if (!attempt.seatPlan) {
        return { outcome: 'refused', reason: 'Attempt ' + attemptId + ' carries no seat plan' };
      }
      const created = SeatPlan.create(attempt.seatPlan);
      if (!created.success || created.value === undefined) {
        return { outcome: 'refused', reason: 'Attempt ' + attemptId + ' carries an invalid seat plan' };
      }
      let workOrder;
      try {
        workOrder = await rt.execution.readSeatWorkOrder(attempt.workOrderId);
      } catch {
        return { outcome: 'refused', reason: 'store-unreadable' };
      }
      if (workOrder === null) {
        return { outcome: 'refused', reason: 'work-order-not-found' };
      }
      const lane = { projectId: workOrder.projectId, role, workOrderId: attempt.workOrderId };
      // The preview answers from the latest attempt's plan, so only that attempt may be named.
      const gathered = await rt.execution.gatherSeatFacts(lane);
      if (gathered.outcome === 'refused') {
        return { outcome: 'refused', reason: gathered.reason };
      }
      const latestId = gathered.facts.latestAttempt?.id;
      if (latestId !== attemptId) {
        return {
          outcome: 'refused',
          reason: `attempt ${attemptId} is not the latest attempt of work order ${attempt.workOrderId}; the latest is ${latestId}`,
        };
      }
      const preview = await rt.execution.previewSeatSelection.execute({
        ...lane,
        attemptId,
        ...(role === 'review' ? { round: attempt.fixNumber } : {}),
      });
      if (preview.outcome === 'refused' || preview.outcome === 'exhausted') {
        return { outcome: 'refused', reason: preview.reason };
      }
      return { outcome: 'selected', role, seatIndex: preview.seatIndex, seat: planSeatOf(preview.seat) };
    },
    accept: async (p, rt) => {
      const attemptId = str(p, 'attemptId');
      const attempt = await rt.execution.attemptRepository.findAttemptById(attemptId);
      const result = await rt.execution.requestAttemptAcceptance.requestAttemptAcceptance({
        attemptId,
        candidateHeadSha: str(p, 'candidateHeadSha') || attempt?.artifacts?.headCommit || '',
        reviewerModel: str(p, 'reviewerModel'),
      });
      // A6: the accept trigger runs auto-merge in the same invocation when the
      // attempt is accepted; off leaves today's result byte-for-byte unchanged.
      if (result.outcome === 'accepted') {
        const autoMerge = await rt.execution.autoMergeAttempt.autoMergeAttempt({ attemptId });
        return autoMerge.outcome === 'off' ? result : { ...result, autoMerge };
      }
      return result;
    },
    'auto-merge': async (p, rt) =>
      rt.execution.autoMergeAttempt.autoMergeAttempt({ attemptId: str(p, 'attemptId') }),
    // EX-1a: an operator cancel for a prepared, never-dispatched attempt. It
    // refuses while a live conducted run still owns the attempt; a stray one
    // no run lists may be cancelled.
    'cancel-prepared': async (p, rt) => {
      // A bare `--attempt-id` followed by another flag parses as `true`; that
      // is a missing id, not the id "true".
      if (typeof p.attemptId !== 'string' || p.attemptId.trim() === '') {
        throw new CliUsageError('attempt cancel-prepared needs --attempt-id');
      }
      const attemptId = str(p, 'attemptId');
      if (p.yes !== true) {
        throw new CliUsageError(
          'attempt cancel-prepared needs --yes: it marks a prepared, never-dispatched attempt cancelled and releases any slot it holds; it contacts no runner and changes no run, branch or pull request.',
        );
      }
      const liveRun = await findLiveRunForAttempt(
        rt.conductor.laneRunRepository,
        rt.conductor.laneRunJournal,
        attemptId,
      );
      if (liveRun !== null) {
        return {
          outcome: 'refused',
          reason: 'run-active',
          runId: liveRun.runId,
          message: 'a live conducted run owns this attempt; use conductor stop <runId>',
        };
      }
      return rt.execution.cancelPreparedAttempt.cancelPreparedAttempt({
        attemptId,
        nowIso: optStr(p, 'nowIso') ?? new Date().toISOString(),
      });
    },
    // E2: a read-only explanation of one attempt; never writes.
    explain: async (p, rt) => {
      const attemptId = str(p, 'attemptId').trim();
      if (attemptId === '') {
        throw new CliUsageError('attempt explain needs --attempt-id');
      }
      return rt.execution.explainAttempt.explainAttempt({ attemptId });
    },
};
