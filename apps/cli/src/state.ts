/**
 * `fleet-v2 state` (lane E1b): a read-only check of every JSON state store
 * the four contexts own, plus `restore`, which replaces a missing or
 * unreadable store from a quarantine copy. CLI only (owner decision D4): no
 * API route reaches this module. `check` never writes, locks, creates or
 * quarantines anything; `restore` writes only under the store's lock after
 * confirmation.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { boundDoctorDetail, type DoctorLine } from '@fleet/onboarding';
import {
  WORK_EXECUTION_STATE_FILES,
  AttemptRepositoryAdapter,
  readAttemptStoreMarker,
  backupStateDatabase,
  ConductorDriverLeaseAdapter,
  LaneRunJournalAdapter,
  isLeaseLapsed,
  LaneRunRepositoryAdapter,
  classifyJournalStore,
  inspectVersionedRecordListBytes,
  liveRunAttemptIds,
  migrateJournalToSegments,
  parseVersionedAttemptStateRecord,
  parseVersionedJournalEntryStateRecord,
  parseVersionedReservationStateRecord,
  planAttemptScopedCompaction,
  rollbackJournalSegments,
  type ActionJournalEntryRecord,
  type AttemptRecord,
  type CapacityReservationRecord,
  type JournalMigrationResult,
  type RestoreStateFileOutcome,
  type StateBackupResult,
  type StateFileCheck,
  type StateFileDescriptor,
  type StateFileReadResult,
} from '@fleet/work-execution';
import { EVIDENCE_AND_ACCEPTANCE_STATE_FILES, EvidenceAssessmentRepositoryAdapter } from '@fleet/evidence-and-acceptance';
import { BRIEF_KNOWLEDGE_STATE_FILES } from '@fleet/brief-knowledge';
import { OPERATOR_COORDINATION_STATE_FILES } from '@fleet/operator-coordination';

import { confirmFromStdin } from './hosts.js';
import { lockClearCommand, type LockClearHooks } from './lock-clear.js';
import { stateDbCommand } from './state-db.js';
import type { CliIo } from './index.js';

export interface StateCliOptions {
  /** The resolved global --state-dir / FLEET_STATE_DIR; runCli passes it. */
  readonly stateDir?: string;
  /** Confirmation for restore; defaults to one stdin y/N prompt. */
  readonly confirm?: (question: string) => Promise<boolean>;
  /** Test seam for `state lock-clear`. */
  readonly lockClearHooks?: LockClearHooks;
}

/** Every store file, in a fixed order: work-execution, evidence, knowledge, coordination. */
export const STATE_FILE_DESCRIPTORS: readonly StateFileDescriptor[] = [
  ...WORK_EXECUTION_STATE_FILES,
  ...EVIDENCE_AND_ACCEPTANCE_STATE_FILES,
  ...BRIEF_KNOWLEDGE_STATE_FILES,
  ...OPERATOR_COORDINATION_STATE_FILES,
];

export const STATE_HELP = `Usage: fleet-v2 [--state-dir <path>] state check | state restore <file> --from <quarantine copy> [--yes] | state compact [--yes] | state migrate-journal [--rollback] [--yes] | state compact-run-journal | state compact-assessments | state backup | state db shadow attempts | state db verify attempts | state db switch attempts [--yes] | state db rollback attempts [--yes] | state export attempts | state lock-clear <lock or guard path> --yes --sole-writer

Read-only check of every JSON state store under the state directory
(--state-dir or FLEET_STATE_DIR): one line per store file (ok, missing,
unreadable: <reason>, invalid record <n>, or unsupported schemaVersion at
record <n>), then each quarantine copy kept for it. It never writes, locks
or quarantines anything. Readable versioned stores report their observed
schemaVersion values, e.g. ok (2 records, schemaVersion 1).

restore replaces only a missing or unreadable store file with a quarantine copy
of the same store that validates fully; <file> is one of the store file names
state check prints; --from is a copy name or path directly inside <state
dir>/quarantine (no symlinks); it shows both record counts, asks y/N unless
--yes, writes under the store's lock and keeps the replaced bytes as a
quarantine copy; it never repairs.

compact removes finished records from attempts.json, journal.json and
reservations.json: only collected or cancelled attempts that no live lane run,
held reservation or unfinished journal entry references, with their finished
journal entries and released reservations. It runs state check first, refuses
(and writes nothing) when any store is unreadable, asks y/N unless --yes,
writes under each store's lock, keeps the last five pre-compaction copies in
<state dir>/quarantine and runs state check again. Exit codes for compact: 0
compacted or nothing to compact; 1 refused, declined or failed; 2 usage. It
refuses with driver-live while the conductor driver lease is live. A segmented
journal is refused: compaction of segmented journals is not supported. It locks one store at a time, so a lane run
saved while it works is only caught by a second read of the lane runs just
before the stores are rewritten.

compact-run-journal folds the run journal's pending tail (run-journal.json.tail) into run-journal.json under
the store's lock, leaving the single-file layout that older builds read. Run it before installing an older
build; the release swap and rollback commands run it for you and refuse if it fails. Exit codes: 0 folded or
nothing pending; 1 failed.

compact-assessments folds the assessments store's pending delta (assessments.json.delta) into
assessments.json under the store's lock, leaving the single-file layout that older builds read. Run it before
installing an older build; the release swap and rollback commands run it for you and refuse if it fails.
Exit codes: 0 folded or nothing pending; 1 failed.

backup copies work-execution.db into <state dir>/backups while the conductor runs, checks the copy and keeps
the newest seven; it prints one line. An unfinished copy (.partial) is counted and never removed. Exit
codes: 0 backed up or no database; 1 refused; 2 usage.

db shadow attempts creates work-execution.db if absent, imports every attempt from attempts.json and puts the
store into shadow; running it again imports again. db verify attempts compares the file and the database in
both directions, changes no record and prints counts and ids. Both hold the lock of attempts.json, which
neither writes. Exit codes: 0 done or equal; 1 a difference, an incomplete comparison (attempts.json is
missing or the shadow error file cannot be read), shadow error lines or a refusal; 2 usage.

db switch attempts moves a store that is in shadow to the database: both sides must be equal with no shadow
error line. It keeps a copy of attempts.json in quarantine and replaces the file with a marker; running it
again completes a switch that stopped before the marker was written. An older build refuses the marker, so
roll the store back before installing one. db rollback
attempts writes the records back to attempts.json and returns the store to shadow. Both refuse with
driver-live while the conductor driver lease is live and ask y/N unless --yes. Exit codes: 0 done; 1 refused
or declined; 2 usage.

export attempts prints every current attempt record as one JSON array on stdout, from whichever side is
the truth (the file or the database named by the marker). It takes no lock, writes nothing and prints
nothing on failure. Exit codes: 0 printed; 1 store unreadable or refused; 2 usage.

migrate-journal converts the legacy journal.json array into the segmented
journal: journal/ holds sealed and active segments and MANIFEST.json, and
journal.json becomes a sentinel beside a hard-linked backup of the legacy file.
--rollback restores the legacy array, keeps every entry appended since, and moves
journal/ aside. It refuses with driver-live while the conductor driver lease is
live, asks y/N unless --yes, and changes nothing when refused. Exit codes for
migrate-journal: 0 migrated or rolled back; 1 refused, declined or failed; 2 usage.

lock-clear: removes one lock file (*.lock) or takeover guard (*.lock.takeover) that the
automatic takeover refuses: an unattributed legacy lock, an empty lock or a stale guard. It
refuses a live holder, another host, an attributed lock and a young file (under 60 s), and it
needs --sole-writer, your assertion that nothing else writes this state directory. It journals
first to <lock>.takeovers.jsonl and prints one line, never the lock's bytes. 0 cleared; 1 refused
or declined; 2 usage.

Exit codes: 0 every store file is readable or missing, 1 any store file is
unreadable or holds an unsupported schemaVersion, 2 usage error (including
no state directory). Exit codes for restore: 0 restored; 1 refused, declined
or invalid candidate; 2 usage.`;

/** `record` or `records` for a count. */
function recordWord(count: number): string {
  return count === 1 ? 'record' : 'records';
}

/** The `, schemaVersion 1` / `, schemaVersions 1, 2` suffix of an ok line. */
function formatSchemaVersions(versions: readonly number[] | undefined): string {
  if (versions === undefined || versions.length === 0) {
    return '';
  }
  const label = versions.length === 1 ? 'schemaVersion' : 'schemaVersions';
  return `, ${label} ${versions.join(', ')}`;
}

/** One status phrase for a store file or quarantine copy. */
export function describeStateFileResult(result: StateFileReadResult): string {
  switch (result.status) {
    case 'ok':
      return `ok (${result.recordCount} ${recordWord(result.recordCount)}${formatSchemaVersions(result.schemaVersions)})`;
    case 'missing':
      return 'missing';
    case 'read-error':
      return `unreadable: cannot read (${result.code})`;
    case 'unreadable':
      return result.recordIndex === null
        ? `unreadable: ${result.detail}`
        : `invalid record ${result.recordIndex}`;
    case 'unknown-version':
      return `unsupported schemaVersion at record ${result.recordIndex}`;
  }
}

export function isBadStateFileResult(result: StateFileReadResult): boolean {
  return (
    result.status === 'unreadable' ||
    result.status === 'read-error' ||
    result.status === 'unknown-version'
  );
}

/** Check every store; Promise.all keeps the descriptors' order, so output is stable. */
export async function checkStateDirectory(stateDir: string): Promise<StateFileCheck[]> {
  return Promise.all(STATE_FILE_DESCRIPTORS.map((descriptor) => descriptor.check(stateDir)));
}

function errorCodeOf(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    return (error as { code: string }).code;
  }
  return 'unknown';
}

/** How the state directory looks, for the first output line. Never creates it. */
async function describeStateDirectory(directory: string): Promise<string> {
  try {
    const stat = await fs.stat(directory);
    return stat.isDirectory() ? '' : ' (not a directory)';
  } catch (error: unknown) {
    const code = errorCodeOf(error);
    return code === 'ENOENT' ? ' (does not exist yet)' : ` (cannot read: ${code})`;
  }
}

async function stateCheck(argv: readonly string[], io: CliIo, stateDir: string): Promise<number> {
  if (argv.length > 0) {
    io.stderr(`Unknown state check argument: ${argv[0]}\n${STATE_HELP}\n`);
    return 2;
  }
  const note = await describeStateDirectory(stateDir);
  io.stdout(`state directory: ${stateDir}${note}\n`);
  const checks = await checkStateDirectory(stateDir);
  let bad = 0;
  for (const check of checks) {
    if (isBadStateFileResult(check.result)) {
      bad += 1;
    }
    io.stdout(`${check.basename}: ${describeStateFileResult(check.result)}\n`);
    for (const copy of check.quarantineCopies) {
      const size = copy.sizeBytes === null ? '' : `, ${copy.sizeBytes} bytes`;
      io.stdout(`  quarantine ${copy.name}: ${describeStateFileResult(copy.result)}${size}\n`);
    }
  }
  if (bad === 0) {
    io.stdout(`state check: all ${checks.length} store files readable or missing\n`);
    return 0;
  }
  io.stdout(`state check: ${bad} of ${checks.length} store files unreadable\n`);
  const copies = checks.reduce((total, check) => total + check.quarantineCopies.length, 0);
  io.stdout(
    copies === 0
      ? 'nothing was changed; no quarantine copies were found\n'
      : 'nothing was changed; the quarantine copies listed above are kept for recovery\n',
  );
  if (copies > 0) {
    io.stdout('restore one with: fleet-v2 state restore <file> --from <quarantine copy name>\n');
  }
  return 1;
}

interface ParsedRestoreArgs {
  readonly from?: string;
  readonly yes: boolean;
  readonly positionals: readonly string[];
}

function parseFromValue(
  token: string,
  argv: readonly string[],
  index: number,
): { readonly value: string | undefined; readonly nextIndex: number } {
  if (token === '--from') {
    return { value: argv[index + 1], nextIndex: index + 1 };
  }
  return { value: token.slice('--from='.length), nextIndex: index };
}

function isInvalidFromValue(value: string | undefined): boolean {
  return value === undefined || value.trim() === '' || value.startsWith('--');
}

function parseRestoreArgs(
  argv: readonly string[],
  io: CliIo,
): ParsedRestoreArgs | null {
  let from: string | undefined;
  let yes = false;
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--yes') {
      yes = true;
      continue;
    }
    if (token === '--from' || token.startsWith('--from=')) {
      if (from !== undefined) {
        io.stderr(`Unknown state restore option: ${token}\n${STATE_HELP}\n`);
        return null;
      }
      const parsed = parseFromValue(token, argv, index);
      index = parsed.nextIndex;
      if (isInvalidFromValue(parsed.value)) {
        io.stderr(`--from requires a quarantine copy name\n${STATE_HELP}\n`);
        return null;
      }
      from = parsed.value;
      continue;
    }
    if (token.startsWith('--')) {
      io.stderr(`Unknown state restore option: ${token}\n${STATE_HELP}\n`);
      return null;
    }
    positionals.push(token);
  }
  return { from, yes, positionals };
}

async function readCurrentStoreFile(
  filePath: string,
): Promise<{ readonly status: 'ok'; readonly bytes: Buffer | null } | { readonly status: 'error'; readonly code: string }> {
  try {
    const bytes = await fs.readFile(filePath);
    return { status: 'ok', bytes };
  } catch (error: unknown) {
    const code = errorCodeOf(error);
    if (code === 'ENOENT') {
      return { status: 'ok', bytes: null };
    }
    return { status: 'error', code };
  }
}

function formatBeforeRecords(result: StateFileReadResult): string {
  if (result.status === 'ok') {
    return String(result.recordCount);
  }
  if (result.status === 'missing') {
    return 'missing';
  }
  if (result.status === 'unknown-version') {
    return 'unsupported';
  }
  return 'unreadable';
}

/** The inputs `stateRestore` needs once usage validation passed; `null` means a usage error was printed. */
function resolveRestoreInputs(
  argv: readonly string[],
  io: CliIo,
): { readonly from: string; readonly yes: boolean; readonly file: string; readonly descriptor: StateFileDescriptor } | null {
  const parsed = parseRestoreArgs(argv, io);
  if (parsed === null) {
    return null;
  }
  const { from, yes, positionals } = parsed;
  if (positionals.length !== 1) {
    io.stderr(`state restore requires exactly one store file\n${STATE_HELP}\n`);
    return null;
  }
  const file = positionals[0]!;
  if (from === undefined) {
    io.stderr(`state restore requires --from <quarantine copy>\n${STATE_HELP}\n`);
    return null;
  }
  const descriptor = STATE_FILE_DESCRIPTORS.find((d) => d.basename === file);
  if (descriptor === undefined) {
    io.stderr(
      `unknown store file '${file}'; expected one of: ${STATE_FILE_DESCRIPTORS.map((d) => d.basename).join(', ')}\n`,
    );
    return null;
  }
  return { from, yes, file, descriptor };
}

/** The four summary lines `state restore` prints before confirmation. */
function printRestoreSummary(
  io: CliIo,
  currentPath: string,
  currentResult: StateFileReadResult,
  current: Buffer | null,
  candidate: Extract<StateFileReadResult, { readonly status: 'ok' }>,
  read: { readonly name: string; readonly bytes: Buffer },
): void {
  const currentSuffix = current === null ? '' : `, ${current.length} bytes, sha256 ${sha256Hex(current).slice(0, 12)}`;
  const before = formatBeforeRecords(currentResult);
  io.stdout(`restore ${currentPath}\n`);
  io.stdout(`  current:   ${describeStateFileResult(currentResult)}${currentSuffix}\n`);
  io.stdout(
    `  candidate: ok (${candidate.recordCount} ${recordWord(candidate.recordCount)}), ${read.bytes.length} bytes, sha256 ${sha256Hex(read.bytes).slice(0, 12)}, from quarantine/${read.name}\n`,
  );
  io.stdout(`  records:   ${before} -> ${candidate.recordCount}\n`);
}

/** A readable or unsupported-version current store is never replaced; prints the refusal and returns true. */
function refuseUnreplaceableCurrent(io: CliIo, file: string, currentResult: StateFileReadResult): boolean {
  if (currentResult.status === 'ok') {
    io.stderr(
      `${file} is readable (${currentResult.recordCount} ${recordWord(currentResult.recordCount)}); state restore replaces only a missing or unreadable store\n`,
    );
    io.stdout('nothing changed\n');
    return true;
  }
  if (currentResult.status === 'unknown-version') {
    io.stderr(`${file} has an unsupported schemaVersion; state restore replaces only a missing or unreadable store\n`);
    io.stdout('nothing changed\n');
    return true;
  }
  return false;
}

/** Run the protected restore; a throw or a CAS refusal fails closed with exit 1, success prints both final lines. */
async function executeRestore(
  io: CliIo,
  stateDir: string,
  descriptor: StateFileDescriptor,
  file: string,
  read: { readonly name: string; readonly bytes: Buffer },
  current: Buffer | null,
): Promise<number> {
  let outcome: RestoreStateFileOutcome;
  try {
    outcome = await descriptor.restore({
      stateDir,
      candidate: read.bytes,
      expectedCurrentSha256: current === null ? null : sha256Hex(current),
      protectNames: [read.name],
    });
  } catch (error: unknown) {
    io.stderr(`restore failed: ${error instanceof Error ? error.message : String(error)}\n`);
    io.stdout('the store file was not changed; run state check to see the quarantine copies\n');
    return 1;
  }
  if (outcome.status === 'refused') {
    io.stderr(`${outcome.reason}\n`);
    io.stdout('nothing changed\n');
    return 1;
  }
  io.stdout(`restored ${file} (${outcome.recordCount} ${recordWord(outcome.recordCount)})\n`);
  io.stdout(outcome.previousCopyPath === null ? 'there was no previous file\n' : `previous bytes kept at ${outcome.previousCopyPath}\n`);
  return 0;
}

/** `fleet-v2 state restore <file> --from <copy> [--yes]` (lane E1b-3b). */
async function stateRestore(
  argv: readonly string[],
  io: CliIo,
  stateDir: string,
  options: StateCliOptions,
): Promise<number> {
  const inputs = resolveRestoreInputs(argv, io);
  if (inputs === null) {
    return 2;
  }
  const { from, yes, file, descriptor } = inputs;
  if (file === 'attempts.json' && (await readAttemptStoreMarker(stateDir)) !== undefined) {
    io.stderr(`${file} holds a marker: the records are in the database; switch back before restoring\n`);
    io.stdout('nothing changed\n');
    return 1;
  }
  const read = await descriptor.readQuarantineCopy(stateDir, from);
  if (read.status === 'refused') {
    io.stderr(`${read.reason}\n`);
    io.stdout('nothing changed\n');
    return 1;
  }
  const candidate = descriptor.inspect(read.bytes);
  if (candidate.status !== 'ok') {
    io.stderr(`candidate ${read.name}: ${describeStateFileResult(candidate)}\n`);
    io.stdout('nothing changed\n');
    return 1;
  }
  const currentPath = path.join(stateDir, file);
  const currentRead = await readCurrentStoreFile(currentPath);
  if (currentRead.status === 'error') {
    io.stderr(`cannot read ${currentPath} (${currentRead.code})\n`);
    io.stdout('nothing changed\n');
    return 1;
  }
  const current = currentRead.bytes;
  const currentResult: StateFileReadResult = current === null ? { status: 'missing' } : descriptor.inspect(current);
  printRestoreSummary(io, currentPath, currentResult, current, candidate, read);
  if (refuseUnreplaceableCurrent(io, file, currentResult)) {
    return 1;
  }
  if (!yes) {
    const confirm = options.confirm ?? confirmFromStdin(io);
    if (!(await confirm(`restore ${file} from ${read.name}? [y/N]`))) {
      io.stdout('nothing changed\n');
      return 1;
    }
  }
  return executeRestore(io, stateDir, descriptor, file, read, current);
}

/** The three attempt-scoped stores `state compact` rewrites, in apply order. */
const COMPACT_BASENAMES = ['attempts.json', 'journal.json', 'reservations.json'] as const;
type CompactBasename = (typeof COMPACT_BASENAMES)[number];

/** A store larger than this is refused rather than read into memory. */
const MAX_COMPACT_STORE_BYTES = 64 * 1024 * 1024;
const MAX_COMPACT_REASON_CHARS = 200;

const COMPACT_CONFIRM_QUESTION = `compact the attempt-scoped stores (${COMPACT_BASENAMES.join(', ')})? [y/N]`;

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A refusal reason that is safe to print: no state-directory path, no free-form error text, bounded. */
function safeCompactReason(reason: string, stateDir: string): string {
  let text = reason;
  if (stateDir !== '') {
    text = text.split(stateDir).join('<state dir>');
  }
  text = text.replace(/\s*\(([^)]*)\)/g, (_match, inner: string) =>
    /^[A-Z][A-Z0-9_]{1,24}$/.test(inner) ? ` (${inner})` : '',
  );
  text = text.replace(/\S*[\\/]\S*/g, '<path>');
  return text.length > MAX_COMPACT_REASON_CHARS ? `${text.slice(0, MAX_COMPACT_REASON_CHARS)}...` : text;
}

function compactRefusal(io: CliIo, message: string): number {
  io.stderr(`state compact refused: ${message}\n`);
  io.stdout('nothing changed\n');
  return 1;
}

function badBasenames(checks: readonly StateFileCheck[]): string {
  return checks
    .filter((check) => isBadStateFileResult(check.result))
    .map((check) => check.basename)
    .join(', ');
}

interface CompactStore<T> {
  readonly basename: CompactBasename;
  readonly sha256: string | null;
  readonly records: readonly T[];
  /** The records are in the database, which keeps every one of them; the file is not rewritten. */
  readonly inDatabase?: boolean;
}

type CompactStoreRead<T> =
  | { readonly ok: true; readonly store: CompactStore<T> }
  | { readonly ok: false; readonly message: string };

/** Read one store through its own parser; a symlink, a non-file, an oversized or an unreadable store is a typed refusal. */
async function readCompactStore<T>(
  stateDir: string,
  basename: CompactBasename,
  parseRecord: Parameters<typeof inspectVersionedRecordListBytes<T>>[1],
): Promise<CompactStoreRead<T>> {
  const target = path.join(stateDir, basename);
  let bytes: Buffer;
  try {
    const stat = await fs.lstat(target);
    if (!stat.isFile()) {
      return { ok: false, message: `${basename} is not a regular file` };
    }
    if (stat.size > MAX_COMPACT_STORE_BYTES) {
      return { ok: false, message: `${basename} is too large to compact` };
    }
    bytes = await fs.readFile(target);
  } catch (error: unknown) {
    const code = errorCodeOf(error);
    if (code === 'ENOENT') {
      return { ok: true, store: { basename, sha256: null, records: [] } };
    }
    return { ok: false, message: `${basename} could not be read (${code})` };
  }
  if (bytes.length > MAX_COMPACT_STORE_BYTES) {
    return { ok: false, message: `${basename} is too large to compact` };
  }
  const inspection = inspectVersionedRecordListBytes(bytes, parseRecord);
  if (inspection.status === 'unknown-version') {
    return { ok: false, message: `${basename} has an unsupported schemaVersion` };
  }
  if (inspection.status !== 'ok') {
    return { ok: false, message: `${basename} is unreadable: ${safeCompactReason(inspection.detail, stateDir)}` };
  }
  const ids = (inspection.records as readonly { readonly id: string }[]).map((record) => record.id);
  if (new Set(ids).size !== ids.length) {
    return { ok: false, message: `${basename} has a duplicate record id` };
  }
  return { ok: true, store: { basename, sha256: sha256Hex(bytes), records: inspection.records } };
}

const ATTEMPTS_KEPT_LINE = 'attempts.json: kept (in the database)\n';

/** The attempt records of the plan: from the file, or from the database when the file is a marker. */
async function readCompactAttempts(stateDir: string): Promise<CompactStoreRead<AttemptRecord>> {
  if ((await readAttemptStoreMarker(stateDir)) === undefined) {
    return readCompactStore<AttemptRecord>(stateDir, 'attempts.json', parseVersionedAttemptStateRecord);
  }
  try {
    const records = await new AttemptRepositoryAdapter({ stateDir, readOnly: true }).listAllAttempts();
    return { ok: true, store: { basename: 'attempts.json', sha256: null, records, inDatabase: true } };
  } catch {
    return { ok: false, message: 'attempts.json could not be read from the database' };
  }
}

async function lstatOrNull(target: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
  try {
    return await fs.lstat(target);
  } catch (error: unknown) {
    if (errorCodeOf(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/** Every segment of a store's path, parents included: a linked parent directory leads out of the state directory too. */
async function linkedSegment(stateDir: string, relativePath: string): Promise<string | null> {
  const segments = relativePath.split('/');
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const prefix = segments.slice(0, depth).join('/');
    const entry = await lstatOrNull(path.join(stateDir, prefix));
    if (entry === null) {
      return null;
    }
    if (entry.isSymbolicLink()) {
      return prefix;
    }
  }
  return null;
}

/** The three rewritten stores: a regular file within the size bound, and no directory squatting on the temp name. */
async function compactStoreProblem(stateDir: string, basename: CompactBasename): Promise<string | null> {
  const store = await lstatOrNull(path.join(stateDir, basename));
  if (store !== null && !store.isFile()) {
    return `${basename} is not a regular file`;
  }
  if (store !== null && store.size > MAX_COMPACT_STORE_BYTES) {
    return `${basename} is too large to compact`;
  }
  const temp = await lstatOrNull(path.join(stateDir, `${basename}.compacted`));
  return temp?.isDirectory() === true ? `${basename}.compacted is a directory` : null;
}

/**
 * Before any store is read: no store path (parents included) may be a link, the three rewritten stores,
 * their `.compacted` temp names and the quarantine directory must be of the right kind, and no rewritten
 * store may exceed the size bound. A link is never followed, so this runs before `state check` reads anything.
 */
async function compactPreflight(stateDir: string): Promise<string | null> {
  try {
    for (const descriptor of STATE_FILE_DESCRIPTORS) {
      const linked = await linkedSegment(stateDir, descriptor.basename);
      if (linked !== null) {
        return `${linked} is a link`;
      }
    }
    for (const basename of COMPACT_BASENAMES) {
      const problem = await compactStoreProblem(stateDir, basename);
      if (problem !== null) {
        return problem;
      }
    }
    const quarantine = await lstatOrNull(path.join(stateDir, 'quarantine'));
    return quarantine !== null && !quarantine.isDirectory() ? 'the quarantine directory is not a real directory' : null;
  } catch (error: unknown) {
    return `the state directory could not be inspected (${errorCodeOf(error)})`;
  }
}

interface CompactPlan {
  readonly stores: readonly CompactStore<{ readonly id: string }>[];
  readonly keepLists: readonly (readonly string[])[];
  readonly removable: readonly ReadonlySet<string>[];
  /** The attempts whose entries the plan removes; a moved store keeps the attempts themselves. */
  readonly releasedAttemptIds: ReadonlySet<string>;
}

/** The attempt ids a live lane run lists; throws when the runs cannot be read. */
async function readLiveRunAttemptIds(stateDir: string): Promise<readonly string[]> {
  const runs = await new LaneRunRepositoryAdapter({ stateDir, readOnly: true }).list();
  const journals = await new LaneRunJournalAdapter({ stateDir, readOnly: true }).listForRuns(
    runs.map((run) => run.runId),
  );
  return liveRunAttemptIds(runs, journals);
}

/** Read the three stores and plan; a string is a refusal message. */
export async function planCompaction(stateDir: string): Promise<CompactPlan | string> {
  const attempts = await readCompactAttempts(stateDir);
  if (!attempts.ok) {
    return attempts.message;
  }
  const journal = await readCompactStore<ActionJournalEntryRecord>(
    stateDir,
    'journal.json',
    parseVersionedJournalEntryStateRecord,
  );
  if (!journal.ok) {
    return journal.message;
  }
  const reservations = await readCompactStore<CapacityReservationRecord>(
    stateDir,
    'reservations.json',
    parseVersionedReservationStateRecord,
  );
  if (!reservations.ok) {
    return reservations.message;
  }
  try {
    const plan = planAttemptScopedCompaction({
      attempts: attempts.store.records,
      reservations: reservations.store.records,
      journalEntries: journal.store.records,
      liveRunAttemptIds: await readLiveRunAttemptIds(stateDir),
    });
    const releasedAttemptIds = new Set(plan.removableAttemptIds);
    const removable = [
      attempts.store.inDatabase === true ? new Set<string>() : releasedAttemptIds,
      new Set(plan.removableJournalEntryIds),
      new Set(plan.removableReservationIds),
    ];
    const stores = [attempts.store, journal.store, reservations.store];
    const keepLists = stores.map((store, index) =>
      store.records.map((record) => record.id).filter((id) => !removable[index]!.has(id)),
    );
    return { stores, keepLists, removable, releasedAttemptIds };
  } catch {
    return 'the lane runs could not be read';
  }
}

/** True when a run now lists an attempt the plan is about to remove, or whose entries it removes (the lane runs moved after the plan was made). */
async function liveRunsMovedUnderPlan(stateDir: string, plan: CompactPlan): Promise<boolean> {
  try {
    const live = await readLiveRunAttemptIds(stateDir);
    return live.some((id) => plan.releasedAttemptIds.has(id));
  } catch {
    return true;
  }
}

/** True when the lease file holds anything but an empty list. */
async function leaseFileHoldsRecords(stateDir: string): Promise<boolean> {
  try {
    const text = (await fs.readFile(path.join(stateDir, 'conductor-driver-lease.json'), 'utf8')).trim();
    if (text === '') {
      return false;
    }
    const parsed: unknown = JSON.parse(text);
    return !(Array.isArray(parsed) && parsed.length === 0);
  } catch (error: unknown) {
    return errorCodeOf(error) !== 'ENOENT';
  }
}

/**
 * True when a live (not lapsed) conductor driver lease is held; an unreadable lease fails closed. Strictly
 * read-only: the adapter is opened read-only, so an unreadable lease file is never quarantined by this check.
 */
async function driverLeaseLive(stateDir: string): Promise<boolean> {
  try {
    const lease = await new ConductorDriverLeaseAdapter({ stateDir, readOnly: true }).read();
    if (lease === null) {
      return await leaseFileHoldsRecords(stateDir);
    }
    return !isLeaseLapsed(lease, new Date().toISOString());
  } catch {
    return true;
  }
}

async function confirmCompaction(io: CliIo, options: StateCliOptions): Promise<boolean> {
  try {
    const confirm = options.confirm ?? confirmFromStdin(io);
    return await confirm(COMPACT_CONFIRM_QUESTION);
  } catch {
    return false;
  }
}

/** The result of one store's compaction attempt; a refusal carries its safe reason. */
type CompactOutcome = Awaited<ReturnType<NonNullable<StateFileDescriptor['compact']>>>;

/** A compaction result that is neither a refusal nor a failure — the only kind the plan can report. */
type CompactSuccessOutcome = Exclude<CompactOutcome, { readonly status: 'refused' }>;

type CompactOneStoreResult =
  | { readonly refusal: string }
  | { readonly outcome: CompactSuccessOutcome };

/** Compact one store through its descriptor; every failure becomes a typed refusal instead of a throw. */
async function compactOneStore(
  stateDir: string,
  store: CompactStore<{ readonly id: string }> & { readonly sha256: string },
  keepIds: readonly string[],
): Promise<CompactOneStoreResult> {
  const descriptor = STATE_FILE_DESCRIPTORS.find((candidate) => candidate.basename === store.basename);
  if (descriptor?.compact === undefined) {
    return { refusal: 'the store cannot be compacted' };
  }
  let outcome: CompactOutcome;
  try {
    outcome = await descriptor.compact({
      stateDir,
      keepIds,
      expectedCurrentSha256: store.sha256,
    });
  } catch {
    return { refusal: 'the compaction failed' };
  }
  if (outcome.status === 'refused') {
    return { refusal: safeCompactReason(outcome.reason, stateDir) };
  }
  const success: CompactSuccessOutcome = outcome;
  return { outcome: success };
}

/** Print the unchanged or compacted line (plus the quarantine note); returns 1 only for a compaction. */
function reportCompactedOutcome(
  io: CliIo,
  basename: CompactBasename,
  outcome: CompactSuccessOutcome,
): number {
  if (outcome.status === 'unchanged') {
    io.stdout(`unchanged ${basename}: ${outcome.recordCount} ${recordWord(outcome.recordCount)}\n`);
    return 0;
  }
  io.stdout(`compacted ${basename}: ${outcome.beforeCount} -> ${outcome.afterCount} records\n`);
  if (outcome.quarantinePath !== null) {
    io.stdout(`pre-compaction bytes kept at quarantine/${path.basename(outcome.quarantinePath)}\n`);
  }
  return 1;
}

/** Apply the plan store by store; the first refusal stops the loop, and stores already compacted stay compacted. */
async function applyCompaction(
  io: CliIo,
  stateDir: string,
  plan: CompactPlan,
): Promise<{ readonly compactedCount: number; readonly failed: boolean }> {
  let compactedCount = 0;
  for (const [index, store] of plan.stores.entries()) {
    if (store.inDatabase === true) {
      io.stdout(ATTEMPTS_KEPT_LINE);
      continue;
    }
    if (store.sha256 === null) {
      io.stdout(`missing ${store.basename}: nothing to compact\n`);
      continue;
    }
    const sha256 = store.sha256;
    const result = await compactOneStore(stateDir, { ...store, sha256 }, plan.keepLists[index]!);
    if ('refusal' in result) {
      io.stderr(`state compact refused: ${store.basename}: ${result.refusal}\n`);
      return { compactedCount, failed: true };
    }
    compactedCount += reportCompactedOutcome(io, store.basename, result.outcome);
  }
  return { compactedCount, failed: false };
}

/** `fleet-v2 state compact [--yes]` (lane EX-3c): the operator half of the state compaction. */
async function stateCompact(
  argv: readonly string[],
  io: CliIo,
  stateDir: string,
  options: StateCliOptions,
): Promise<number> {
  const unknownOption = argv.find((token) => token !== '--yes');
  if (unknownOption !== undefined) {
    io.stderr(`Unknown state compact option: ${unknownOption}\n${STATE_HELP}\n`);
    return 2;
  }
  const preflight = await compactPreflight(stateDir);
  if (preflight !== null) {
    return compactRefusal(io, preflight);
  }
  if (await driverLeaseLive(stateDir)) {
    return compactRefusal(io, 'driver-live');
  }
  if ((await classifyJournalStore(stateDir)).kind !== 'legacy') {
    return compactRefusal(io, 'journal is segmented');
  }
  let before: StateFileCheck[];
  try {
    before = await checkStateDirectory(stateDir);
  } catch {
    return compactRefusal(io, 'the state check could not run');
  }
  const badBefore = badBasenames(before);
  if (badBefore !== '') {
    return compactRefusal(io, `${badBefore} is not readable`);
  }
  const plan = await planCompaction(stateDir);
  if (typeof plan === 'string') {
    return compactRefusal(io, plan);
  }
  if (plan.stores.every((store, index) => plan.keepLists[index]!.length === store.records.length)) {
    if (plan.stores[0]!.inDatabase === true) {
      io.stdout(ATTEMPTS_KEPT_LINE);
    }
    io.stdout('state compact: nothing to compact\n');
    return 0;
  }
  if (!argv.includes('--yes') && !(await confirmCompaction(io, options))) {
    io.stdout('nothing changed\n');
    return 1;
  }
  if (await liveRunsMovedUnderPlan(stateDir, plan)) {
    return compactRefusal(io, 'the lane runs changed while the plan was being made');
  }
  const { compactedCount, failed } = await applyCompaction(io, stateDir, plan);
  io.stdout(`state compact: ${compactedCount} of ${COMPACT_BASENAMES.length} stores compacted\n`);
  let after: StateFileCheck[];
  try {
    after = await checkStateDirectory(stateDir);
  } catch {
    io.stderr('state check after compaction failed: the state check could not run\n');
    return 1;
  }
  const badAfter = badBasenames(after);
  if (badAfter !== '') {
    io.stderr(`state check after compaction failed: ${badAfter}\n`);
    return 1;
  }
  io.stdout(`state check after compaction: all ${after.length} store files readable or missing\n`);
  return failed ? 1 : 0;
}

interface MigrateJournalArgs {
  readonly rollback: boolean;
  readonly yes: boolean;
}

const MIGRATE_JOURNAL_QUESTION = 'migrate journal.json to the segmented journal layout? [y/N]';
const ROLLBACK_JOURNAL_QUESTION = 'roll the segmented journal back to journal.json? [y/N]';

function parseMigrateJournalArgs(argv: readonly string[], io: CliIo): MigrateJournalArgs | null {
  let rollback = false;
  let yes = false;
  for (const token of argv) {
    if (token === '--rollback') {
      rollback = true;
    } else if (token === '--yes') {
      yes = true;
    } else if (token.startsWith('--')) {
      io.stderr(`Unknown state migrate-journal option: ${token}\n${STATE_HELP}\n`);
      return null;
    } else {
      io.stderr(`Unexpected state migrate-journal argument\n${STATE_HELP}\n`);
      return null;
    }
  }
  return { rollback, yes };
}

function migrateJournalRefusal(io: CliIo, reason: string): number {
  io.stderr(`state migrate-journal refused: ${reason}\n`);
  io.stdout('nothing changed\n');
  return 1;
}

async function confirmJournalChange(io: CliIo, options: StateCliOptions, question: string): Promise<boolean> {
  try {
    const confirm = options.confirm ?? confirmFromStdin(io);
    return await confirm(question);
  } catch {
    return false;
  }
}

/** `fleet-v2 state migrate-journal [--rollback] [--yes]`: convert the journal layout, or roll it back. */
async function stateMigrateJournal(
  argv: readonly string[],
  io: CliIo,
  stateDir: string,
  options: StateCliOptions,
): Promise<number> {
  const args = parseMigrateJournalArgs(argv, io);
  if (args === null) {
    return 2;
  }
  if (await driverLeaseLive(stateDir)) {
    return migrateJournalRefusal(io, 'driver-live');
  }
  const question = args.rollback ? ROLLBACK_JOURNAL_QUESTION : MIGRATE_JOURNAL_QUESTION;
  if (!args.yes && !(await confirmJournalChange(io, options, question))) {
    io.stdout('nothing changed\n');
    return 1;
  }
  let result: JournalMigrationResult;
  try {
    const nowIso = new Date().toISOString();
    result = args.rollback
      ? await rollbackJournalSegments(stateDir, { nowIso })
      : await migrateJournalToSegments(stateDir, { nowIso });
  } catch {
    io.stderr('state migrate-journal failed; run state check to see the journal state\n');
    return 1;
  }
  if (result.status === 'refused') {
    return migrateJournalRefusal(io, result.reason);
  }
  if (result.status === 'rolled-back') {
    io.stdout(`rolled back journal: ${result.entryCount} entries, ${result.attemptCount} attempts\n`);
  } else {
    io.stdout(`migrated journal to segments: ${result.entryCount} entries, ${result.attemptCount} attempts\n`);
    if (result.backupName !== undefined) {
      io.stdout(`legacy journal kept as ${path.basename(result.backupName)}\n`);
    }
  }
  return 0;
}

/** The doctor's state line: PASS, FAIL naming the bad files, or UNKNOWN. */
export async function stateDoctorLine(stateDir: string): Promise<DoctorLine> {
  const base = { scope: 'state' as const, subject: stateDir, check: 'state-files' };
  try {
    const checks = await checkStateDirectory(stateDir);
    const bad = checks.filter((check) => isBadStateFileResult(check.result)).map((check) => check.basename);
    if (bad.length === 0) {
      return { ...base, status: 'PASS', detail: boundDoctorDetail(`${checks.length} store files readable or missing`) };
    }
    return {
      ...base,
      status: 'FAIL',
      detail: boundDoctorDetail(`run fleet-v2 state check; unreadable: ${bad.join(', ')}`),
    };
  } catch {
    return { ...base, status: 'UNKNOWN', detail: 'the state check could not run' };
  }
}

function backupLine(result: Extract<StateBackupResult, { outcome: 'backed-up' }>): string {
  const parts = [
    `state backup: backed-up ${result.name}`,
    `${result.records} records`,
    result.retentionSkipped
      ? 'old copies not removed (backup folder unreadable or holds too many entries)'
      : `${result.removed} old copies removed`,
  ];
  if (result.notRemoved > 0) parts.push(`${result.notRemoved} could not be removed`);
  if (result.unfinished > 0) {
    parts.push(`${result.unfinished} unfinished ${result.unfinished === 1 ? 'copy' : 'copies'} left`);
  }
  return `${parts.join(', ')}\n`;
}

async function stateBackup(argv: readonly string[], io: CliIo, stateDir: string): Promise<number> {
  if (argv.length > 0) {
    io.stderr(`state backup takes no arguments\n${STATE_HELP}\n`);
    return 2;
  }
  let result: StateBackupResult;
  try {
    result = await backupStateDatabase({ stateDir, nowIso: new Date().toISOString() });
  } catch {
    io.stderr('state backup failed\n');
    return 1;
  }
  if (result.outcome === 'refused') {
    io.stderr(`state backup: refused (${result.reason})\n`);
    return 1;
  }
  io.stdout(result.outcome === 'no-database' ? 'state backup: no-database\n' : backupLine(result));
  return 0;
}

/** `fleet-v2 state export attempts`: print the current attempt records as one JSON array. */
async function stateExport(argv: readonly string[], io: CliIo, stateDir: string): Promise<number> {
  if (argv.length !== 1 || argv[0] !== 'attempts') {
    io.stderr(`state export takes one store: attempts\n${STATE_HELP}\n`);
    return 2;
  }
  let records: readonly AttemptRecord[];
  try {
    records = await new AttemptRepositoryAdapter({ stateDir, readOnly: true }).listAllAttempts();
  } catch {
    io.stderr('state export: attempts could not be read\n');
    return 1;
  }
  io.stdout(`${JSON.stringify(records)}\n`);
  return 0;
}

/** `fleet-v2 state <subcommand>` dispatch. */
export async function stateCommand(
  argv: readonly string[],
  io: CliIo,
  options: StateCliOptions = {},
): Promise<number> {
  const subcommand = argv[0] ?? '';
  if (
    subcommand === 'help' ||
    subcommand === '--help' ||
    subcommand === '-h' ||
    argv[1] === '--help' ||
    argv[1] === '-h'
  ) {
    io.stdout(`${STATE_HELP}\n`);
    return 0;
  }
  if (
    subcommand !== 'check' &&
    subcommand !== 'restore' &&
    subcommand !== 'compact' &&
    subcommand !== 'migrate-journal' &&
    subcommand !== 'compact-run-journal' &&
    subcommand !== 'compact-assessments' &&
    subcommand !== 'backup' &&
    subcommand !== 'db' &&
    subcommand !== 'export' &&
    subcommand !== 'lock-clear'
  ) {
    io.stderr(`Unknown state subcommand: ${subcommand === '' ? '(none)' : subcommand}\n${STATE_HELP}\n`);
    return 2;
  }
  if (options.stateDir === undefined) {
    io.stderr(`state ${subcommand} needs a state directory: pass --state-dir <path> or set FLEET_STATE_DIR\n`);
    return 2;
  }
  if (subcommand === 'check') {
    return stateCheck(argv.slice(1), io, options.stateDir);
  }
  if (subcommand === 'compact') {
    return stateCompact(argv.slice(1), io, options.stateDir, options);
  }
  if (subcommand === 'lock-clear') {
    return lockClearCommand(argv.slice(1), io, options.stateDir, {
      ...(options.confirm !== undefined ? { confirm: options.confirm } : {}),
      ...(options.lockClearHooks !== undefined ? { hooks: options.lockClearHooks } : {}),
      defaultConfirm: confirmFromStdin,
    });
  }
  if (subcommand === 'db') {
    return stateDbCommand(argv.slice(1), io, options.stateDir, {
      confirm: options.confirm ?? confirmFromStdin(io),
    });
  }
  if (subcommand === 'backup') {
    return stateBackup(argv.slice(1), io, options.stateDir);
  }
  if (subcommand === 'export') {
    return stateExport(argv.slice(1), io, options.stateDir);
  }
  if (subcommand === 'compact-run-journal') {
    if (argv.length > 1) {
      io.stderr(`state compact-run-journal takes no arguments\n${STATE_HELP}\n`);
      return 2;
    }
    try {
      const result = await new LaneRunJournalAdapter({ stateDir: options.stateDir }).compactTail();
      io.stdout(
        result.outcome === 'none'
          ? 'run journal: no pending tail\n'
          : `run journal: folded ${result.folded} pending entries into run-journal.json\n`,
      );
      return 0;
    } catch {
      io.stderr('state compact-run-journal failed; run state check to see the run journal state\n');
      return 1;
    }
  }
  if (subcommand === 'compact-assessments') {
    if (argv.length > 1) {
      io.stderr(`state compact-assessments takes no arguments\n${STATE_HELP}\n`);
      return 2;
    }
    try {
      const result = await new EvidenceAssessmentRepositoryAdapter({ stateDir: options.stateDir }).compactDelta();
      io.stdout(
        result.outcome === 'none'
          ? 'assessments: no pending delta\n'
          : `assessments: folded ${result.folded} pending records into assessments.json\n`,
      );
      return 0;
    } catch {
      io.stderr('state compact-assessments failed; run state check to see the assessments state\n');
      return 1;
    }
  }
  if (subcommand === 'migrate-journal') {
    return stateMigrateJournal(argv.slice(1), io, options.stateDir, options);
  }
  return stateRestore(argv.slice(1), io, options.stateDir, options);
}
