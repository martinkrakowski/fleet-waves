/**
 * Notices a git `log`, `show` or `reflog` read in the adapters folder that does
 * not turn signature output off. Such a read follows `log.showSignature` from
 * the repository it reads and can start a signature program. Pass
 * `--no-show-signature` directly after the subcommand, as the other pinned
 * reads do. When a read has another reason, add one row to `ALLOWED_READS` with
 * its file, exact count and true reason.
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

/** True of an array literal or a call whose direct string elements name a history command without the option. */
function historyReadIn(node: ts.Node): boolean {
  let elements: readonly ts.Expression[] | null = null;
  if (ts.isArrayLiteralExpression(node)) {
    elements = node.elements;
  } else if (ts.isCallExpression(node) && node.arguments.length >= 2) {
    elements = node.arguments;
  }
  if (elements === null) {
    return false;
  }
  const words = elements.filter(ts.isStringLiteralLike).map((element) => element.text);
  return words.some((word) => HISTORY_COMMANDS.has(word)) && !words.includes(OPTION);
}

/** Number of uncovered history reads in one source text. `reflog show` is one list, so it counts once. */
function scanSourceText(text: string): number {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (historyReadIn(node)) {
      count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('source.ts', text, PARSE_OPTIONS));
  return count;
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
    const count = scanSourceText(readFileSync(path, 'utf8'));
    if (count > 0) {
      found.set(relative(ADAPTERS, path).replaceAll('\\', '/'), count);
    }
  }
  return found;
}

interface AllowedRead {
  /** Relative to the adapters folder, forward slashes. */
  readonly file: string;
  /** The read this row accounts for. */
  readonly what: string;
  readonly count: number;
  readonly reason: string;
}

const SHARED_PINS = 'the shared settings switch the signature output off';
const BLOB = 'a blob is shown, no commit is shown';
const SYSTEMCTL = 'systemctl show, not git';

const ALLOWED_READS: readonly AllowedRead[] = [
  { file: 'WorkspaceAdapter.adapter.ts', what: 'reflog show', count: 1, reason: SHARED_PINS },
  { file: 'WorkspaceAdapter.adapter.ts', what: 'show -s', count: 2, reason: SHARED_PINS },
  { file: 'LaneArchiveAdapter.adapter.ts', what: 'log', count: 1, reason: SHARED_PINS },
  { file: 'WorkspaceAdapter.adapter.ts', what: 'show <stage:path>', count: 1, reason: BLOB },
  { file: 'NamedBreakRun.helper.ts', what: 'show <rev>:<path>', count: 1, reason: `${BLOB}; the caller passes the shared settings` },
  { file: 'InvariantSnapshotAdapter.adapter.ts', what: 'systemctl show', count: 1, reason: SYSTEMCTL },
  { file: 'ScheduledJobsProbe.helper.ts', what: 'systemctl show', count: 1, reason: SYSTEMCTL },
];

/** Every place whose count differs from the table, both ways, as a line that names the file. */
function differencesOf(found: ReadonlyMap<string, number>, allowed: readonly AllowedRead[]): string[] {
  const expected = new Map<string, number>();
  for (const row of allowed) {
    expected.set(row.file, (expected.get(row.file) ?? 0) + row.count);
  }
  return [...new Set([...found.keys(), ...expected.keys()])].sort().flatMap((file) => {
    const count = found.get(file) ?? 0;
    const want = expected.get(file) ?? 0;
    if (count === want) {
      return [];
    }
    let advice: string;
    if (want === 0) {
      advice = `pass '${OPTION}' or add a row with this count and a true reason`;
    } else if (count === 0) {
      advice = 'the reads are gone: remove or lower the rows in ALLOWED_READS';
    } else {
      advice = `pass '${OPTION}' or give ALLOWED_READS the right count and a true reason`;
    }
    return [`${file}: expected ${want}, found ${count}; ${advice}`];
  });
}

describe('git history reads in the adapters', () => {
  it('every git history read in the adapters is covered', () => {
    const found = readsOfAdapters();
    const differences = differencesOf(found, ALLOWED_READS);
    expect(differences, differences.join('\n')).toEqual([]);

    // Both ways: a read without its row and a row whose count is wrong each name the file.
    expect(differencesOf(new Map([...found, ['ReadyUnitSourceAdapter.adapter.ts', 1]]), ALLOWED_READS)).toEqual([
      `ReadyUnitSourceAdapter.adapter.ts: expected 0, found 1; pass '${OPTION}' or add a row with this count and a true reason`,
    ]);
    expect(differencesOf(found, ALLOWED_READS.map((row, index) => (index === 0 ? { ...row, count: row.count + 1 } : row)))).toEqual([
      expect.stringMatching(/^WorkspaceAdapter\.adapter\.ts: expected 5, found 4;/),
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
      expect(scanSourceText(text), text).toBe(count);
    }
  });
});
