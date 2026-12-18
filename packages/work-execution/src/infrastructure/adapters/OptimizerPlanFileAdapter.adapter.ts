import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import type {
  OptimizerPlan,
  OptimizerPlanPort,
  OptimizerPlanWriteResult,
} from '../../application/ports/out/OptimizerPlanPort.out-port.js';

const MAX_PLAN_BYTES = 4 * 1024 * 1024;
const OPTIMIZER_DIRECTORY = 'optimizer';
const PLAN_LATEST_FILE = 'plan-latest.md';
const ZONED_ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

const PLAN_NOT_WRITTEN: OptimizerPlanWriteResult = {
  ok: false,
  reason: 'plan-not-written',
};

export interface OptimizerPlanFileAdapterOptions {
  /** The state directory that owns the optimizer's plan files. */
  readonly stateDir: string;
}

/**
 * Writes optimizer plans beneath one state directory's `optimizer` folder.
 *
 * The versioned JSON plan and the latest Markdown rendering are staged in
 * temporary files and installed with atomic renames. The adapter reads no
 * state and writes no plan store other than these two files.
 *
 * The two files are one write: when the rendering cannot be installed, the
 * versioned plan this write installed is rolled back, so an ordinary failed
 * write leaves the store as it was found. A plan already stored under the
 * same name is kept aside while the new one is installed and put back when the
 * write fails. A kept-aside plan that cannot be put back is never thrown
 * away: it stays in the optimizer directory as the last copy of the plan the
 * store held, and the plan this write installed stays under its name as well,
 * so a failed write never loses either version.
 */
export class OptimizerPlanFileAdapter implements OptimizerPlanPort {
  readonly #stateDir: string;

  constructor(options: OptimizerPlanFileAdapterOptions) {
    this.#stateDir = options.stateDir;
  }

  async writePlan(plan: OptimizerPlan, nowIso: string): Promise<OptimizerPlanWriteResult> {
    const timestamp = optimizerTimestamp(nowIso);
    if (timestamp === null || this.#stateDir.length === 0) {
      return PLAN_NOT_WRITTEN;
    }

    let planJson: string | undefined;
    let markdown: string;
    try {
      const serialized = JSON.stringify(plan);
      if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_PLAN_BYTES) {
        return PLAN_NOT_WRITTEN;
      }
      planJson = serialized;
      markdown = renderPlan(plan);
    } catch {
      return PLAN_NOT_WRITTEN;
    }

    const optimizerDirectory = join(this.#stateDir, OPTIMIZER_DIRECTORY);
    const versionedPlan = join(optimizerDirectory, `plan-${timestamp}.json`);
    const latestPlan = join(optimizerDirectory, PLAN_LATEST_FILE);
    const temporaryPaths = new Set<string>();
    let keptAsidePlan: string | undefined;
    let installedPlan = false;

    try {
      await fs.mkdir(optimizerDirectory, { recursive: true });

      const planTemporaryPath = temporaryPath(optimizerDirectory, 'plan-json');
      temporaryPaths.add(planTemporaryPath);
      await fs.writeFile(planTemporaryPath, planJson, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });

      const markdownTemporaryPath = temporaryPath(optimizerDirectory, 'plan-latest');
      temporaryPaths.add(markdownTemporaryPath);
      await fs.writeFile(markdownTemporaryPath, markdown, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });

      keptAsidePlan = await keepPlanAside(versionedPlan, optimizerDirectory);
      if (keptAsidePlan !== undefined) {
        temporaryPaths.add(keptAsidePlan);
      }

      await fs.rename(planTemporaryPath, versionedPlan);
      temporaryPaths.delete(planTemporaryPath);
      installedPlan = true;

      await fs.rename(markdownTemporaryPath, latestPlan);
      temporaryPaths.delete(markdownTemporaryPath);

      if (keptAsidePlan !== undefined) {
        // The new plan is installed; the plan it replaced is no longer stored.
        await fs.rm(keptAsidePlan, { force: true }).catch(() => {});
        keptAsidePlan = undefined;
      }

      return { ok: true };
    } catch {
      const restored = await restorePlan(versionedPlan, keptAsidePlan, installedPlan);
      await Promise.all(
        [...temporaryPaths].map(async (temporaryPath) => {
          if (!restored && temporaryPath === keptAsidePlan) {
            // The kept-aside plan could not be put back under its name, so it
            // stays where it is: it is the last copy of the plan the store
            // held, and removing it would lose that plan for good.
            return;
          }
          await fs.rm(temporaryPath, { force: true }).catch(() => {});
        }),
      );
      return PLAN_NOT_WRITTEN;
    }
  }
}

/**
 * Moves a plan already stored under that name aside, so that a failed write
 * can put it back instead of dropping it. `undefined` when the store holds no
 * plan under that name yet.
 */
async function keepPlanAside(
  versionedPlan: string,
  directory: string,
): Promise<string | undefined> {
  const keptAsidePath = temporaryPath(directory, 'plan-json-previous');
  try {
    await fs.rename(versionedPlan, keptAsidePath);
    return keptAsidePath;
  } catch (error: unknown) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Puts the versioned plan back the way the write found it: the plan kept
 * aside goes back under its name, and a plan this write installed is removed
 * when there is none to put back.
 *
 * Returns `false` when the kept-aside plan could not be put back under its
 * name. It then stays where it is and the plan this write installed stays
 * under its name as well, so that neither version of the plan is lost.
 */
async function restorePlan(
  versionedPlan: string,
  keptAsidePlan: string | undefined,
  installedPlan: boolean,
): Promise<boolean> {
  if (keptAsidePlan === undefined) {
    if (installedPlan) {
      // No plan was stored under that name before this write, so the plan
      // this write installed goes instead: the store is left as it was
      // found, without a plan whose rendering was never written.
      await fs.rm(versionedPlan, { force: true }).catch(() => {});
    }
    return true;
  }

  try {
    await fs.rename(keptAsidePlan, versionedPlan);
    return true;
  } catch {
    // The kept-aside plan cannot be put back under its name. It stays where
    // it is, and the plan this write installed stays under its name, so that
    // neither version is lost.
    return false;
  }
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'ENOENT'
  );
}

function optimizerTimestamp(nowIso: string): string | null {
  if (typeof nowIso !== 'string') {
    return null;
  }

  const match = ZONED_ISO_DATE_TIME.exec(nowIso);
  if (match === null) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return null;
  }

  return nowIso.replace(/[^0-9TZ]/g, '');
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function renderPlan(plan: OptimizerPlan): string {
  const lines: string[] = ['# Optimizer plan', '', '## Waves'];
  for (const wave of plan.waves) {
    lines.push(`- wave ${wave.index}: ${wave.unitIds.join(', ')}`);
  }

  lines.push('', '## Held units');
  for (const unitId of plan.held) {
    lines.push(`- ${unitId}`);
  }

  lines.push('', '## Blocked units');
  for (const blocked of plan.blocked) {
    lines.push(`- ${blocked.unitId}: ${blocked.reason}`);
  }

  lines.push('', '## Conflicts');
  for (const conflict of plan.conflicts) {
    lines.push(`- ${conflict.unitA}, ${conflict.unitB}: ${conflict.reason}`);
  }

  lines.push('', '## Unlock amendments');
  for (const amendment of plan.unlockAmendments) {
    lines.push(`- ${amendment.unitId}: ${amendment.reason}`);
  }

  lines.push('', '## Unlock batches');
  for (const batch of plan.unlockBatches) {
    lines.push(`- ${batch.unitIds.join(', ')}: ${batch.reason}`);
  }

  lines.push('', '## Stale findings');
  for (const finding of plan.stale) {
    lines.push(`- ${finding.unitId}: ${finding.code}`);
  }

  lines.push('', '## Brief lint findings');
  for (const finding of plan.briefLint) {
    lines.push(`- ${finding.unitId}: ${finding.code}`);
  }

  lines.push('', '## Capacity notices');
  for (const notice of plan.capacityNotices) {
    lines.push(`- ${notice.code}`);
  }

  lines.push('', '## Seat suggestions');
  for (const suggestion of plan.seatSuggestions) {
    lines.push(`- ${suggestion.unitId}: action=${suggestion.action} reason=${suggestion.reason}`);
  }

  return `${lines.join('\n')}\n`;
}

function temporaryPath(directory: string, label: string): string {
  return join(directory, `.${label}-${randomUUID()}.tmp`);
}
