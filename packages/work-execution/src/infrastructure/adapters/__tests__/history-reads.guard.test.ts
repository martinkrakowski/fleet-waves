/**
 * Notices a git `log`, `show` or `reflog` read in the adapters folder that does
 * not turn signature output off. Such a read follows `log.showSignature` from
 * the repository it reads and can start a signature program. Pass
 * `--no-show-signature` directly after the subcommand, as the other pinned
 * reads do. When a read has another reason, add one row to `ALLOWED_READS` with
 * its file, kind, exact count and true reason. Each row is checked on its own.
 *
 * It also notices a raw `['git', ...]` list in a product source of the folder:
 * a git call that carries none of the shared settings follows the repository's
 * own configuration and can start a helper. Use `pinnedLocalGitArgv`,
 * `pinnedGitFolderArgv` or `pinnedRemoteGitArgv` from `GitClonePinning.helper.ts`
 * instead. An env wrapper does not hide a raw call: setting its own environment
 * does not turn off the repository's settings, so `['env', ..., 'git', ...]` is
 * counted too. An env list carrying `CLONE_GIT_CONFIG_PINS` is accepted because
 * the shared settings include the signature override. A caller with another
 * reason gets one row in `ALLOWED_PLAIN_GIT` with its file, exact count and true
 * reason.
 *
 * It is a tripwire, not a proof. It does not see:
 * - commands inside shell script text;
 * - lists built from variables.
 * A call with a spread of an unknown list is therefore not checked here. Test
 * files and declaration files are no product sources and are not scanned.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { CLONE_GIT_CONFIG_PINS } from '../GitClonePinning.helper.js';

const ADAPTERS = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OPTION = '--no-show-signature';
const HISTORY_COMMANDS = new Set(['log', 'show', 'reflog']);
const SHARED_GIT_CONFIG_PINS = 'CLONE_GIT_CONFIG_PINS';
/** The scan parses several hundred sources, which takes some seconds on a busy host. */
const SCAN_LIMIT_MS = 60_000;

/** Comments are not read, so they are not parsed either. */
const PARSE_OPTIONS: ts.CreateSourceFileOptions = {
  languageVersion: ts.ScriptTarget.Latest,
  jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
};

/** The kind of an uncovered history read, or null when the node is not one. */
function historyReadKind(node: ts.Node): string | null {
  let elements: readonly ts.Expression[] | null = null;
  if (ts.isArrayLiteralExpression(node)) {
    elements = node.elements;
  } else if (ts.isCallExpression(node) && node.arguments.length >= 2) {
    elements = node.arguments;
  }
  if (elements === null) {
    return null;
  }
  const words = elements.filter(ts.isStringLiteralLike).map((element) => element.text);
  if (!words.some((word) => HISTORY_COMMANDS.has(word)) || words.includes(OPTION)) {
    return null;
  }
  if (words.includes('reflog') && words.includes('show')) {
    return 'reflog show';
  }
  if (words.includes('log')) {
    return 'log';
  }
  return words.includes('-s') ? 'show -s' : 'show';
}

/** An array literal that runs git directly or behind an env wrapper. */
function isPlainGitList(node: ts.Node): boolean {
  if (!ts.isArrayLiteralExpression(node) || node.elements.length === 0) {
    return false;
  }
  const first = node.elements[0];
  if (first === undefined || !ts.isStringLiteralLike(first)) {
    return false;
  }
  if (first.text === 'git') {
    return true;
  }
  if (first.text !== 'env') {
    return false;
  }

  const gitIndex = node.elements.findIndex((element) => ts.isStringLiteralLike(element) && element.text === 'git');
  if (gitIndex === -1) {
    return false;
  }
  const sharedPinsIndex = node.elements.findIndex(
    (element) =>
      ts.isSpreadElement(element) &&
      ts.isIdentifier(element.expression) &&
      element.expression.text === SHARED_GIT_CONFIG_PINS,
  );
  return sharedPinsIndex === -1 || sharedPinsIndex < gitIndex;
}

/** What one source holds: the uncovered history reads by kind, and the number of raw git lists. */
interface SourceScan {
  readonly reads: Map<string, number>;
  readonly plainGit: number;
}

/** The uncovered history reads and the raw git lists of one source text. */
function scanSource(text: string): SourceScan {
  const reads = new Map<string, number>();
  let plainGit = 0;
  const visit = (node: ts.Node): void => {
    const kind = historyReadKind(node);
    if (kind !== null) {
      reads.set(kind, (reads.get(kind) ?? 0) + 1);
    }
    if (isPlainGitList(node)) {
      plainGit += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('source.ts', text, PARSE_OPTIONS));
  return { reads, plainGit };
}

function isProductSource(path: string): boolean {
  return /(?<!\.test|\.d)\.ts$/.test(path) && !path.split(/[\\/]/).includes('__tests__');
}

/** Every product source in the adapters folder. A missing folder throws, and so does one without a source. */
function sourcesInAdapters(): string[] {
  const files = readdirSync(ADAPTERS, { recursive: true, encoding: 'utf8' }).filter(isProductSource);
  if (files.length === 0) {
    throw new Error(`no source file below ${ADAPTERS}: correct ADAPTERS`);
  }
  return files.map((file) => join(ADAPTERS, file));
}

const placeOf = (file: string, what: string): string => `${file} ${what}`;

/** What the whole folder holds. Every source is parsed once, for both scans. */
interface AdaptersScan {
  readonly reads: Map<string, number>;
  readonly plainGit: Map<string, number>;
}

function scanAdapters(): AdaptersScan {
  const reads = new Map<string, number>();
  const plainGit = new Map<string, number>();
  for (const path of sourcesInAdapters()) {
    const file = relative(ADAPTERS, path).replaceAll('\\', '/');
    const scan = scanSource(readFileSync(path, 'utf8'));
    for (const [kind, count] of scan.reads) {
      reads.set(placeOf(file, kind), count);
    }
    if (scan.plainGit > 0) {
      plainGit.set(placeOf(file, 'git'), scan.plainGit);
    }
  }
  return { reads, plainGit };
}

/** One row of an allowlist: what it accounts for, how many, and why. */
interface AllowedCount {
  /** Relative to the adapters folder, forward slashes. */
  readonly file: string;
  /** What this row accounts for. */
  readonly what: string;
  readonly count: number;
  readonly reason: string;
}

/** What to say when a count differs from its row: uncovered by a row, gone, or another number. */
interface Advice {
  readonly uncovered: string;
  readonly gone: string;
  readonly wrong: string;
}

const SHARED_PINS = 'the shared settings switch the signature output off';
const BLOB = 'a blob is shown, no commit is shown';
const SYSTEMCTL = 'systemctl show, not git';

const ALLOWED_READS: readonly AllowedCount[] = [
  { file: 'WorkspaceAdapter.adapter.ts', what: 'reflog show', count: 1, reason: SHARED_PINS },
  { file: 'WorkspaceAdapter.adapter.ts', what: 'show -s', count: 2, reason: SHARED_PINS },
  { file: 'LaneArchiveAdapter.adapter.ts', what: 'log', count: 1, reason: SHARED_PINS },
  { file: 'WorkspaceAdapter.adapter.ts', what: 'show', count: 1, reason: BLOB },
  { file: 'NamedBreakRun.helper.ts', what: 'show', count: 1, reason: `${BLOB}; the caller passes the shared settings` },
  { file: 'InvariantSnapshotAdapter.adapter.ts', what: 'show', count: 1, reason: SYSTEMCTL },
  { file: 'ScheduledJobsProbe.helper.ts', what: 'show', count: 1, reason: SYSTEMCTL },
];

const MIRROR_CWD = 'the mirror is named by cwd; the adapter builds its own argv';
const WORKTREE_C = 'the worktree is named by -C; each call adds its own fixed settings';
const CLONE_C = 'the clone is named by -C; the probe adds --no-optional-locks';
const OWN_SETTINGS = 'the call adds its own fixed settings';
const OWN_ENVIRONMENT = 'the call sets its own environment and fixed settings';
const OWN_OPTION = 'the log turns the signature output off itself';

/** Every raw git list a product source holds: one row per file, its exact count and why the list is there. */
const ALLOWED_PLAIN_GIT: readonly AllowedCount[] = [
  { file: 'ArchiveBundleAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_ENVIRONMENT },
  { file: 'AttemptArtifactAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_ENVIRONMENT },
  { file: 'AttemptReviewLocator.helper.ts', what: 'git', count: 1, reason: OWN_ENVIRONMENT },
  { file: 'BriefAuthoringAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_ENVIRONMENT },
  { file: 'GatePredicateAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_ENVIRONMENT },
  { file: 'GitMirrorPatchIdentityAdapter.adapter.ts', what: 'git', count: 6, reason: MIRROR_CWD },
  { file: 'GitMirrorReceiptCarryEvidenceAdapter.adapter.ts', what: 'git', count: 7, reason: MIRROR_CWD },
  { file: 'InvariantSnapshotAdapter.adapter.ts', what: 'git', count: 2, reason: CLONE_C },
  { file: 'LaneDiffCheckAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_ENVIRONMENT },
  { file: 'LaneEditSaveAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_ENVIRONMENT },
  { file: 'NamedBreakRun.helper.ts', what: 'git', count: 1, reason: `${BLOB}; the call adds its own fixed settings` },
  { file: 'PinnedCommitReadAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_ENVIRONMENT },
  { file: 'ProjectProbeAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_SETTINGS },
  { file: 'RepositoryFactsAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_ENVIRONMENT },
  { file: 'WorkUnitFactsAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_OPTION },
  { file: 'WorkspaceAdapter.adapter.ts', what: 'git', count: 3, reason: WORKTREE_C },
  { file: 'WorktreePoolAdapter.adapter.ts', what: 'git', count: 1, reason: OWN_ENVIRONMENT },
];

/** Every count whose value differs from its row, both ways, as a line that names the file and kind. */
function differencesOf(found: ReadonlyMap<string, number>, allowed: readonly AllowedCount[], advice: Advice): string[] {
  const rows = new Map(allowed.map((row) => [placeOf(row.file, row.what), row]));
  return [...new Set([...found.keys(), ...rows.keys()])].sort().flatMap((place) => {
    const count = found.get(place) ?? 0;
    const want = rows.get(place)?.count ?? 0;
    if (count === want) {
      return [];
    }
    let text: string;
    if (want === 0) {
      text = advice.uncovered;
    } else if (count === 0) {
      text = advice.gone;
    } else {
      text = advice.wrong;
    }
    return [`${place}: expected ${want}, found ${count}; ${text}`];
  });
}

const READ_ADVICE: Advice = {
  uncovered: `pass '${OPTION}' or add a row with this count and a true reason`,
  gone: 'the read is gone: remove or lower the row in ALLOWED_READS',
  wrong: `pass '${OPTION}' or give ALLOWED_READS the right count and a true reason`,
};

const PLAIN_GIT_ADVICE: Advice = {
  uncovered: 'use the shared pinned helper or add a row with this count and a true reason',
  gone: 'the list is gone: remove or lower the row in ALLOWED_PLAIN_GIT',
  wrong: 'use the shared pinned helper or give ALLOWED_PLAIN_GIT the right count and a true reason',
};

describe('git calls in the adapters', () => {
  it('every git history read in the adapters is covered', () => {
    const { reads } = scanAdapters();
    expect(new Set(ALLOWED_READS.map((row) => placeOf(row.file, row.what))).size).toBe(ALLOWED_READS.length);
    const differences = differencesOf(reads, ALLOWED_READS, READ_ADVICE);
    expect(differences, differences.join('\n')).toEqual([]);

    // Both ways: a read without its row and a row whose count is wrong each name the file and kind.
    expect(differencesOf(new Map([...reads, ['ReadyUnitSourceAdapter.adapter.ts log', 1]]), ALLOWED_READS, READ_ADVICE)).toEqual([
      `ReadyUnitSourceAdapter.adapter.ts log: expected 0, found 1; pass '${OPTION}' or add a row with this count and a true reason`,
    ]);
    expect(differencesOf(reads, ALLOWED_READS.map((row, index) => (index === 0 ? { ...row, count: row.count + 1 } : row)), READ_ADVICE)).toEqual([
      expect.stringMatching(/^WorkspaceAdapter\.adapter\.ts reflog show: expected 2, found 1;/),
    ]);
    // Compensating changes between rows of one file do not pass: each row is checked on its own.
    expect(
      differencesOf(
        reads,
        ALLOWED_READS.map((row, index) => {
          if (index === 0) return { ...row, count: row.count - 1 };
          return index === 1 ? { ...row, count: row.count + 1 } : row;
        }),
        READ_ADVICE,
      ),
    ).toEqual([
      expect.stringMatching(/^WorkspaceAdapter\.adapter\.ts reflog show: expected 0, found 1;/),
      expect.stringMatching(/^WorkspaceAdapter\.adapter\.ts show -s: expected 3, found 2;/),
    ]);
  }, SCAN_LIMIT_MS);

  it('every raw git list in a product source is covered', () => {
    const { plainGit } = scanAdapters();
    expect(new Set(ALLOWED_PLAIN_GIT.map((row) => placeOf(row.file, row.what))).size).toBe(ALLOWED_PLAIN_GIT.length);
    expect(ALLOWED_PLAIN_GIT.every((row) => row.reason !== '')).toBe(true);
    const differences = differencesOf(plainGit, ALLOWED_PLAIN_GIT, PLAIN_GIT_ADVICE);
    expect(differences, differences.join('\n')).toEqual([]);

    // The adapter that reads the ready unit source goes through the shared helper.
    expect(plainGit.get('ReadyUnitSourceAdapter.adapter.ts git') ?? 0).toBe(0);

    // A new raw list names the file and the count.
    expect(differencesOf(new Map([...plainGit, ['ReadyUnitSourceAdapter.adapter.ts git', 1]]), ALLOWED_PLAIN_GIT, PLAIN_GIT_ADVICE)).toEqual([
      'ReadyUnitSourceAdapter.adapter.ts git: expected 0, found 1; use the shared pinned helper or add a row with this count and a true reason',
    ]);
    // A row whose count is wrong names the file and the count.
    expect(
      differencesOf(
        plainGit,
        ALLOWED_PLAIN_GIT.map((row) =>
          row.file === 'GitMirrorPatchIdentityAdapter.adapter.ts' ? { ...row, count: row.count + 1 } : row,
        ),
        PLAIN_GIT_ADVICE,
      ),
    ).toEqual([
      expect.stringMatching(/^GitMirrorPatchIdentityAdapter\.adapter\.ts git: expected 7, found 6; use the shared pinned helper/),
    ]);
    // A row whose list is gone is named too, so the row is tightened.
    const stale = ALLOWED_PLAIN_GIT.map((row) => (row.file === 'WorkUnitFactsAdapter.adapter.ts' ? { ...row, count: 0 } : row));
    expect(differencesOf(plainGit, stale, PLAIN_GIT_ADVICE)).toEqual([
      expect.stringMatching(/^WorkUnitFactsAdapter\.adapter\.ts git: expected 0, found 1; use the shared pinned helper/),
    ]);
  }, SCAN_LIMIT_MS);

  it('the shared settings switch the signature output off', () => {
    expect(
      CLONE_GIT_CONFIG_PINS.some((flag, index) => flag === '-c' && CLONE_GIT_CONFIG_PINS[index + 1] === 'log.showSignature=false'),
    ).toBe(true);
    expect(ALLOWED_READS.filter((row) => row.reason === SHARED_PINS).map((row) => row.what)).toEqual(['reflog show', 'show -s', 'log']);
  });

  it('the scan finds a history read without the option', () => {
    const texts: readonly (readonly [string, number])[] = [
      ["const argv = ['git', 'log', '--first-parent', 'origin/main'];", 1],
      ["const argv = ['git', 'log', '--no-show-signature', '--first-parent', 'origin/main'];", 0],
      ["run('git', 'log', '--format=%s', commit);", 1],
      ["run('git', 'log', '--no-show-signature', '--format=%s', commit);", 0],
      ["const argv = ['git', '-C', path, 'reflog', 'show', '-1', '--format=%gD', 'HEAD'];", 1],
      ["const argv = ['systemctl', '--user', 'show', unit];", 1],
      ["const argv = ['git', 'status', '--porcelain'];", 0],
      ["run('show');", 0],
    ];
    for (const [text, count] of texts) {
      const total = [...scanSource(text).reads.values()].reduce((sum, value) => sum + value, 0);
      expect(total, text).toBe(count);
    }
  });

  it('the scan finds a raw git list and leaves the pinned helper alone', () => {
    const raw = "const argv = ['git', '-C', repo, 'rev-parse', 'HEAD'];";
    expect(scanSource(raw).plainGit).toBe(1);
    expect(scanSource("const argv = pinnedLocalGitArgv(repo, ['rev-parse', 'HEAD']);").plainGit).toBe(0);

    // An env wrapper leaves the git call just as raw. Its own environment does
    // not turn off `log.showSignature` from the repository configuration.
    expect(scanSource("const argv = ['env', 'git', '-C', checkout, 'log', '--format=%s', 'HEAD'];").plainGit).toBe(1);
    expect(scanSource("const argv = ['env', '--chdir=/tmp', 'git', '-C', checkout, 'log', 'HEAD'];").plainGit).toBe(1);
    expect(scanSource("const argv = ['env', 'X=1', 'git', '-C', checkout, 'log', 'HEAD'];").plainGit).toBe(1);

    // The shared config pins include the signature override, so that env-wrapped form is accepted.
    expect(
      scanSource("const argv = ['env', 'X=1', 'git', '-C', repo, ...CLONE_GIT_CONFIG_PINS, 'rev-parse', 'HEAD'];").plainGit,
    ).toBe(0);
  });
});
