/**
 * Notices a git `log`, `show` or `reflog` read in the adapters folder that does
 * not turn signature output off. Such a read follows `log.showSignature` from
 * the repository it reads and can start a signature program. Pass
 * `--no-show-signature` directly after the subcommand, as the other pinned
 * reads do. When a read has another reason, add one row to `ALLOWED_READS` with
 * its file, kind, exact count and true reason. Each row is checked on its own.
 *
 * It is a tripwire, not a proof. It does not see:
 * - commands inside shell script text;
 * - lists built from variables.
 * A call with a spread of an unknown list is therefore not checked here.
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

/** Uncovered history reads in one source text by kind. `reflog show` is one list, so it counts once. */
function scanSourceText(text: string): Map<string, number> {
  const reads = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    const kind = historyReadKind(node);
    if (kind !== null) {
      reads.set(kind, (reads.get(kind) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('source.ts', text, PARSE_OPTIONS));
  return reads;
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

function readsOfAdapters(): Map<string, number> {
  const found = new Map<string, number>();
  for (const path of sourcesInAdapters()) {
    const file = relative(ADAPTERS, path).replaceAll('\\', '/');
    for (const [kind, count] of scanSourceText(readFileSync(path, 'utf8'))) {
      found.set(placeOf(file, kind), count);
    }
  }
  return found;
}

interface AllowedRead {
  /** Relative to the adapters folder, forward slashes. */
  readonly file: string;
  /** The kind of read this row accounts for. */
  readonly what: string;
  readonly count: number;
  readonly reason: string;
}

const placeOf = (file: string, what: string): string => `${file} ${what}`;

const SHARED_PINS = 'the shared settings switch the signature output off';
const BLOB = 'a blob is shown, no commit is shown';
const SYSTEMCTL = 'systemctl show, not git';

const ALLOWED_READS: readonly AllowedRead[] = [
  { file: 'WorkspaceAdapter.adapter.ts', what: 'reflog show', count: 1, reason: SHARED_PINS },
  { file: 'WorkspaceAdapter.adapter.ts', what: 'show -s', count: 2, reason: SHARED_PINS },
  { file: 'LaneArchiveAdapter.adapter.ts', what: 'log', count: 1, reason: SHARED_PINS },
  { file: 'WorkspaceAdapter.adapter.ts', what: 'show', count: 1, reason: BLOB },
  { file: 'NamedBreakRun.helper.ts', what: 'show', count: 1, reason: `${BLOB}; the caller passes the shared settings` },
  { file: 'InvariantSnapshotAdapter.adapter.ts', what: 'show', count: 1, reason: SYSTEMCTL },
  { file: 'ScheduledJobsProbe.helper.ts', what: 'show', count: 1, reason: SYSTEMCTL },
];

/** Every read whose count differs from its row, both ways, as a line that names the file and kind. */
function differencesOf(found: ReadonlyMap<string, number>, allowed: readonly AllowedRead[]): string[] {
  const rows = new Map(allowed.map((row) => [placeOf(row.file, row.what), row]));
  return [...new Set([...found.keys(), ...rows.keys()])].sort().flatMap((place) => {
    const count = found.get(place) ?? 0;
    const want = rows.get(place)?.count ?? 0;
    if (count === want) {
      return [];
    }
    let advice: string;
    if (want === 0) {
      advice = `pass '${OPTION}' or add a row with this count and a true reason`;
    } else if (count === 0) {
      advice = 'the read is gone: remove or lower the row in ALLOWED_READS';
    } else {
      advice = `pass '${OPTION}' or give ALLOWED_READS the right count and a true reason`;
    }
    return [`${place}: expected ${want}, found ${count}; ${advice}`];
  });
}

describe('git history reads in the adapters', () => {
  it('every git history read in the adapters is covered', () => {
    const found = readsOfAdapters();
    expect(new Set(ALLOWED_READS.map((row) => placeOf(row.file, row.what))).size).toBe(ALLOWED_READS.length);
    const differences = differencesOf(found, ALLOWED_READS);
    expect(differences, differences.join('\n')).toEqual([]);

    // Both ways: a read without its row and a row whose count is wrong each name the file and kind.
    expect(differencesOf(new Map([...found, ['ReadyUnitSourceAdapter.adapter.ts log', 1]]), ALLOWED_READS)).toEqual([
      `ReadyUnitSourceAdapter.adapter.ts log: expected 0, found 1; pass '${OPTION}' or add a row with this count and a true reason`,
    ]);
    expect(differencesOf(found, ALLOWED_READS.map((row, index) => (index === 0 ? { ...row, count: row.count + 1 } : row)))).toEqual([
      expect.stringMatching(/^WorkspaceAdapter\.adapter\.ts reflog show: expected 2, found 1;/),
    ]);
    // Compensating changes between rows of one file do not pass: each row is checked on its own.
    expect(
      differencesOf(
        found,
        ALLOWED_READS.map((row, index) => {
          if (index === 0) return { ...row, count: row.count - 1 };
          return index === 1 ? { ...row, count: row.count + 1 } : row;
        }),
      ),
    ).toEqual([
      expect.stringMatching(/^WorkspaceAdapter\.adapter\.ts reflog show: expected 0, found 1;/),
      expect.stringMatching(/^WorkspaceAdapter\.adapter\.ts show -s: expected 3, found 2;/),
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
      const total = [...scanSourceText(text).values()].reduce((sum, value) => sum + value, 0);
      expect(total, text).toBe(count);
    }
  });
});
