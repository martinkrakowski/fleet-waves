/**
 * Gate command progress: one best-effort journal entry per running gate
 * command (`<prefix>progress:<index>`), and the status-side reader. The entry
 * never carries a verdict, and its id suffix is not all digits, so the
 * predicate-result projections skip it.
 */

import { containsSecretShape } from '@fleet/shared';
import { FIRST_TEST_PART_JOB } from '../../domain/gate-phases.js';
import type { LaneRunGatingView } from '../ports/in/InspectLaneRunsPort.in-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';

// Runs 0..9 are the whole gate or its fast phase; 10..19 are the slow phase of a two-phase gate.
const GATE_RUN_SCAN_MAX = 19;
const NAME_MAX_CHARS = 200;
const WITHHELD_NAME = 'name withheld';
/** The attempt number the role `c900` of a gate sequence's supervisor reads as; real retries stop at 3. */
const SEQUENCE_ATTEMPT = 9;

/** Same format as the use case's gate run prefix (run 0 has no suffix). */
function progressRunPrefix(attemptId: string, head: string, run: number): string {
  return run === 0 ? `${attemptId}:accept:${head}:` : `${attemptId}:accept:${head}/g${run}:`;
}

/** A job role `c<attempt * 100 + index>`: the command index and the retry attempt (0 for the original run). */
function roleOf(ref: string): { index: number; attempt: number } | null {
  const match = /-c(\d{1,6})$/.exec(typeof ref === 'string' ? ref : '');
  if (match === null) {
    return null;
  }
  const role = Number.parseInt(match[1]!, 10);
  return { index: role % 100, attempt: Math.floor(role / 100) };
}

/** The progress entry for the lowest running command index, or null when none can be built. */
export function gateProgressEntryFor(input: {
  prefix: string;
  jobRefs: readonly string[];
  commandNames: readonly string[];
}): { id: string; detail: string } | null {
  if (input.jobRefs.length === 0) {
    return null;
  }
  let lowest: { index: number; attempt: number } | null = null;
  for (const ref of input.jobRefs) {
    const role = roleOf(ref);
    if (role === null) {
      return null;
    }
    // The supervisor of a gate sequence (`c900`) is no command; the command it is at is listed beside it.
    if (role.attempt === SEQUENCE_ATTEMPT) {
      continue;
    }
    // A part of a split `yarn test` is shown as that command.
    if (role.index >= FIRST_TEST_PART_JOB) {
      role.index = input.commandNames.findIndex((name) => name.endsWith(': yarn test'));
      if (role.index === -1) {
        return null;
      }
    }
    if (lowest === null || role.index < lowest.index || (role.index === lowest.index && role.attempt > lowest.attempt)) {
      lowest = role;
    }
  }
  if (lowest === null || lowest.index >= input.commandNames.length) {
    return null;
  }
  try {
    const rawName = input.commandNames[lowest.index]!.slice(0, NAME_MAX_CHARS);
    const name = containsSecretShape(rawName) ? WITHHELD_NAME : rawName;
    const fields: (number | string)[] = [lowest.index, input.commandNames.length, name];
    if (lowest.attempt > 0) {
      fields.push(lowest.attempt);
    }
    const detail = fields.map((field) => encodeURIComponent(String(field))).join(' ');
    return { id: `${input.prefix}progress:${lowest.index}`, detail };
  } catch {
    return null;
  }
}

function parseDigits(text: string): number | null {
  return /^\d{1,9}$/.test(text) ? Number.parseInt(text, 10) : null;
}

interface SafeEntry {
  readonly id: string;
  readonly detail: string | null;
  readonly recordedAtIso: unknown;
}

function safeEntryOf(raw: unknown, attemptId: string): SafeEntry | null {
  try {
    if (raw === null || typeof raw !== 'object') {
      return null;
    }
    const entry = raw as Record<string, unknown>;
    const id = entry['id'];
    if (typeof id !== 'string' || entry['attemptId'] !== attemptId || entry['action'] !== 'accept') {
      return null;
    }
    const detail = entry['detail'];
    return {
      id,
      detail: typeof detail === 'string' ? detail : null,
      recordedAtIso: entry['recordedAtIso'],
    };
  } catch {
    return null;
  }
}

type ParsedProgress = LaneRunGatingView & { readonly index: number; readonly attempt: number };

function parseProgress(entry: SafeEntry, idIndex: number): ParsedProgress | null {
  if (entry.detail === null) {
    return null;
  }
  const fields = entry.detail.split(' ');
  if (fields.length !== 3 && fields.length !== 4) {
    return null;
  }
  try {
    const index = parseDigits(decodeURIComponent(fields[0]!));
    const total = parseDigits(decodeURIComponent(fields[1]!));
    const name = decodeURIComponent(fields[2]!);
    const attempt = fields.length === 4 ? parseDigits(decodeURIComponent(fields[3]!)) : 0;
    if (
      index === null || total === null || total < 1 || index >= total || index !== idIndex ||
      attempt === null || (fields.length === 4 && attempt < 1)
    ) {
      return null;
    }
    return {
      index,
      attempt,
      commandNumber: index + 1,
      commandCount: total,
      name,
      startedAtIso: typeof entry.recordedAtIso === 'string' ? entry.recordedAtIso : '',
      state: 'pending',
      line: `gating: command ${index + 1} of ${total}: ${name}${attempt > 0 ? ` (retry ${attempt})` : ''}`,
    };
  } catch {
    return null;
  }
}

function safeEntriesOf(entries: unknown, attemptId: string): SafeEntry[] {
  const safe: SafeEntry[] = [];
  if (!Array.isArray(entries)) {
    return safe;
  }
  for (let i = 0; i < entries.length; i += 1) {
    const entry = safeEntryOf(entries[i], attemptId);
    if (entry !== null) {
      safe.push(entry);
    }
  }
  return safe;
}

/** The best progress record of one run; 'ended' when a predicate result is stored. */
function bestProgressOf(inRun: readonly SafeEntry[], prefix: string): ParsedProgress | null | 'ended' {
  let best: ParsedProgress | null = null;
  for (const entry of inRun) {
    const suffix = entry.id.slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      if (Number.parseInt(suffix, 10) >= 1) {
        return 'ended';
      }
      continue;
    }
    if (!suffix.startsWith('progress:')) {
      continue;
    }
    const idIndex = parseDigits(suffix.slice('progress:'.length));
    const parsed = idIndex === null ? null : parseProgress(entry, idIndex);
    if (parsed !== null && (best === null || parsed.index > best.index || (parsed.index === best.index && parsed.attempt >= best.attempt))) {
      best = parsed;
    }
  }
  return best;
}

/** The running-command view from the stored journal entries; entries are untrusted. */
export function readGateProgress(entries: unknown, attemptId: string, headSha: string): LaneRunGatingView | null {
  const safe = safeEntriesOf(entries, attemptId);
  for (let run = GATE_RUN_SCAN_MAX; run >= 0; run -= 1) {
    const prefix = progressRunPrefix(attemptId, headSha, run);
    const inRun = safe.filter((entry) => entry.id.startsWith(prefix));
    if (inRun.length === 0) {
      continue;
    }
    const best = bestProgressOf(inRun, prefix);
    if (best === null || best === 'ended') {
      return null;
    }
    return {
      commandNumber: best.commandNumber,
      commandCount: best.commandCount,
      name: best.name,
      startedAtIso: best.startedAtIso,
      state: best.state,
      line: best.line,
    };
  }
  return null;
}

/** The gating view for a run's status, or null; every failure to read yields null. */
export async function gatingViewOf(
  deps: {
    attemptRepo?: Pick<AttemptRepositoryPort, 'findAttemptById'>;
    executionJournal?: { listJournalEntriesForAttempt?: ExecutionJournalPort['listJournalEntriesForAttempt'] };
  },
  state: unknown,
  attemptId: string | null,
): Promise<LaneRunGatingView | null> {
  if (state !== 'gating' || typeof attemptId !== 'string' || attemptId.length === 0) {
    return null;
  }
  const attemptRepo = deps.attemptRepo;
  const journal = deps.executionJournal;
  if (attemptRepo === undefined || journal === undefined || typeof journal.listJournalEntriesForAttempt !== 'function') {
    return null;
  }
  try {
    const attempt = await attemptRepo.findAttemptById(attemptId);
    const head = attempt?.artifacts?.headCommit;
    if (typeof head !== 'string' || head.length === 0) {
      return null;
    }
    const entries: unknown = await journal.listJournalEntriesForAttempt(attemptId);
    return readGateProgress(entries, attemptId, head);
  } catch {
    return null;
  }
}
