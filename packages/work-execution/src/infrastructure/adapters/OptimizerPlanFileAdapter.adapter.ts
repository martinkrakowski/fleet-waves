import { randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { join } from 'node:path';

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';

import type {
  OptimizerPlan,
  OptimizerPlanPort,
  OptimizerPlanWriteResult,
} from '../../application/ports/out/OptimizerPlanPort.out-port.js';

const MAX_PLAN_BYTES = 4 * 1024 * 1024;
const OPTIMIZER_DIRECTORY = 'optimizer';
const PLAN_LATEST_FILE = 'plan-latest.md';
const FRACTION_PATTERN = /\.(\d{1,9})(?=Z|[+-]\d{2}:\d{2}$)/;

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
 * temporary files and installed with atomic renames over their names, so
 * neither name is ever absent while a write runs. A plan already stored under
 * the same name is held through a second link to its content, never moved:
 * when the rendering cannot be installed, the held plan is renamed back over
 * the name. When even that cannot be done the Markdown is removed as well, so
 * a new plan is never left beside the rendering of another one, and the write
 * is reported as not written. The adapter reads no state and writes no plan
 * store other than these two files.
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

    let planJson: string;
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
    let heldPlan: string | undefined;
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

      heldPlan = await holdStoredPlan(versionedPlan, optimizerDirectory);
      if (heldPlan !== undefined) {
        temporaryPaths.add(heldPlan);
      }

      installedPlan = true;
      await fs.rename(planTemporaryPath, versionedPlan);
      temporaryPaths.delete(planTemporaryPath);

      await fs.rename(markdownTemporaryPath, latestPlan);
      temporaryPaths.delete(markdownTemporaryPath);

      if (heldPlan !== undefined) {
        // The new plan is installed; the plan it replaced is no longer stored.
        await fs.rm(heldPlan, { force: true }).catch(() => {});
      }

      return { ok: true };
    } catch {
      const restored = await restorePlan(versionedPlan, heldPlan, installedPlan);
      if (!restored) {
        // The stored plan could not be put back, so the rendering of it is
        // removed too: the new plan is never left beside another plan's
        // rendering. The held copy stays as the last copy of the stored plan.
        await fs.rm(latestPlan, { force: true }).catch(() => {});
        if (heldPlan !== undefined) {
          temporaryPaths.delete(heldPlan);
        }
      }
      await Promise.all(
        [...temporaryPaths].map(async (path) => {
          await fs.rm(path, { force: true }).catch(() => {});
        }),
      );
      return PLAN_NOT_WRITTEN;
    }
  }
}

/**
 * Holds a plan already stored under that name through a second link to its
 * content (a copy where links are unavailable), so that a failed write can put
 * it back. The stored name is never moved. `undefined` when the store holds no
 * plan under that name yet.
 */
async function holdStoredPlan(
  versionedPlan: string,
  directory: string,
): Promise<string | undefined> {
  const heldPath = temporaryPath(directory, 'plan-json-previous');
  try {
    await fs.link(versionedPlan, heldPath);
    return heldPath;
  } catch (error: unknown) {
    if (isMissingFile(error)) {
      return undefined;
    }
  }
  try {
    await fs.copyFile(versionedPlan, heldPath, fsConstants.COPYFILE_EXCL);
    return heldPath;
  } catch (error: unknown) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Puts the versioned plan back the way the write found it: the held plan is
 * renamed over the name, and a plan this write installed is removed when there
 * is none to put back. Returns `false` when the stored plan could not be put
 * back; the held copy then stays in the directory.
 */
async function restorePlan(
  versionedPlan: string,
  heldPlan: string | undefined,
  installedPlan: boolean,
): Promise<boolean> {
  if (!installedPlan) {
    return true;
  }
  try {
    if (heldPlan === undefined) {
      await fs.rm(versionedPlan, { force: true });
    } else {
      await fs.rename(heldPlan, versionedPlan);
    }
    return true;
  } catch {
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

/**
 * The file-name key of an instant: the instant in UTC, so that two spellings
 * of one instant share a key and two different instants never do.
 */
function optimizerTimestamp(nowIso: string): string | null {
  if (!isZonedIsoDateTime(nowIso)) {
    return null;
  }
  const fraction = FRACTION_PATTERN.exec(nowIso)?.[1] ?? '';
  const wholeSeconds = nowIso.replace(FRACTION_PATTERN, '');
  const milliseconds = Date.parse(wholeSeconds);
  if (Number.isNaN(milliseconds)) {
    return null;
  }
  const utc = new Date(milliseconds).toISOString();
  if (!/^\d{4}-/.test(utc)) {
    return null;
  }
  const digits = fraction.replace(/0+$/, '').padEnd(3, '0');
  return `${utc.slice(0, 19).replace(/[^0-9T]/g, '')}${digits}Z`;
}

function renderPlan(plan: OptimizerPlan): string {
  const lines: string[] = ['# Optimizer plan', '', '## Waves'];
  for (const wave of plan.waves) {
    lines.push(`- wave ${wholeNumber(wave.index)}: ${ids(wave.unitIds)}`);
  }

  lines.push('', '## Held units');
  for (const unitId of plan.held) {
    lines.push(`- ${field(unitId)}`);
  }

  lines.push('', '## Blocked units');
  for (const blocked of plan.blocked) {
    lines.push(`- ${field(blocked.unitId)}: ${field(blocked.reason)}`);
  }

  lines.push('', '## Conflicts');
  for (const conflict of plan.conflicts) {
    lines.push(`- ${field(conflict.unitA)}, ${field(conflict.unitB)}: ${field(conflict.reason)}`);
  }

  lines.push('', '## Unlock amendments');
  for (const amendment of plan.unlockAmendments) {
    lines.push(`- ${field(amendment.unitId)}: ${field(amendment.reason)}`);
  }

  lines.push('', '## Unlock batches');
  for (const batch of plan.unlockBatches) {
    lines.push(`- ${ids(batch.unitIds)}: ${field(batch.reason)}`);
  }

  lines.push('', '## Stale findings');
  for (const finding of plan.stale) {
    lines.push(`- ${field(finding.unitId)}: ${field(finding.code)}`);
  }

  lines.push('', '## Brief lint findings');
  for (const finding of plan.briefLint) {
    lines.push(`- ${field(finding.unitId)}: ${field(finding.code)}`);
  }

  lines.push('', '## Capacity notices');
  for (const notice of plan.capacityNotices) {
    lines.push(`- ${field(notice.code)}`);
  }

  lines.push('', '## Seat suggestions');
  for (const suggestion of plan.seatSuggestions) {
    lines.push(`- ${field(suggestion.unitId)}: action=${field(suggestion.action)} reason=${field(suggestion.reason)}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * A rendered field is a single line of printable text. A value with a line
 * break or another control character is refused, so a stored id can never
 * start a line of its own in the rendering.
 */
function field(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || hasControlCharacter(value)) {
    throw new TypeError('unrenderable plan field');
  }
  return value;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function ids(values: readonly unknown[]): string {
  return values.map(field).join(', ');
}

function wholeNumber(value: unknown): string {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError('unrenderable plan field');
  }
  return String(value);
}

function temporaryPath(directory: string, label: string): string {
  return join(directory, `.${label}-${randomUUID()}.tmp`);
}
