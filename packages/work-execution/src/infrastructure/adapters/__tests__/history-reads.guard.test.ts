/**
 * Two checks of the product sources in the adapters folder and in the command line application, both on the syntax tree and both closed: what a check
 * does not recognise is reported, and only a row below, with the exact text and a reason, lets it stand.
 *
 * 1. Every string literal that is the word `git`, or a path that ends in it, wherever it stands. The one accepted
 *    form is a list element directly followed by the shared settings: `'git', ...CLONE_GIT_CONFIG_PINS`, with only
 *    `-C <path>`, `--no-optional-locks` or `--no-replace-objects` in between, and no later literal that names a
 *    pinned setting again or includes a file with settings. Use `pinnedLocalGitArgv`, `pinnedGitFolderArgv` or `pinnedRemoteGitArgv`.
 * 2. Every list or call with the word `log`, `show` or `reflog` that does not pass `--no-show-signature`: such a read
 *    follows `log.showSignature` of the repository it reads and can start a signature program.
 *
 * A row names its text, not a number: a changed or new call has another text and is reported, a row whose text is
 * gone is reported too. The same text a second time in the same file is the same command and is covered by its row.
 *
 * Not seen: a program name that is put together at run time or comes from another folder; git inside the text of a
 * shell script; the content of a list that is spread in behind the shared settings; whether the environment in front
 * of `git` is the shared one. Test files and declaration files are no product sources and are not read.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { CLONE_GIT_CONFIG_PINS } from '../GitClonePinning.helper.js';

const ADAPTERS = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = 'apps/cli/src/';
/** Each folder with what stands in front of its file names in a row. */
const FOLDERS = [[ADAPTERS, ''], [resolve(ADAPTERS, '../../../../..', CLI), CLI]] as const;
const OPTION = '--no-show-signature';
const HISTORY_COMMANDS = new Set(['log', 'show', 'reflog']);
const PINS = 'CLONE_GIT_CONFIG_PINS';
const PINS_MODULES = new Set(['./GitClonePinning.helper.js', '@fleet/hostd-protocol', '@fleet/work-execution']);
const PINNED_KEYS = CLONE_GIT_CONFIG_PINS.filter((word) => word !== '-c').map((word) => word.split('=')[0]!.toLowerCase());
/** The scan parses several hundred sources, which takes some seconds on a busy host. */
const SCAN_LIMIT_MS = 60_000;

/** Comments are not read, so they are not parsed either. */
const PARSE_OPTIONS: ts.CreateSourceFileOptions = {
  languageVersion: ts.ScriptTarget.Latest,
  jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
};

/** The words of a list as one line: a literal as its text, anything else as its source. */
function lineOf(elements: readonly ts.Node[], source: ts.SourceFile): string {
  return elements
    .map((element) => (ts.isStringLiteralLike(element) ? element.text : element.getText(source)).replace(/\s+/g, ' '))
    .join(' ');
}

/** True when the name of the shared settings means the shared settings in this source, and nothing else. */
function importsPins(source: ts.SourceFile): boolean {
  let imported = false;
  let redeclared = false;
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && node.name.text === PINS) {
      const from = node.parent.parent.parent.moduleSpecifier;
      imported = node.propertyName === undefined && ts.isStringLiteral(from) && PINS_MODULES.has(from.text);
    } else if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) &&
      ts.isIdentifier(node.name) && node.name.text === PINS
    ) {
      redeclared = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return imported && !redeclared;
}

/** Settings that read another file, which can hold any setting. */
const INCLUDE_KEYS = ['include.path', 'includeif.'];

/** True when a later word names a pinned setting, or a file with settings: git takes the last value it is given. */
function namesPinnedKey(element: ts.Expression): boolean {
  let text = '';
  if (ts.isStringLiteralLike(element)) text = element.text;
  else if (ts.isTemplateExpression(element)) text = element.head.text;
  return [...PINNED_KEYS, ...INCLUDE_KEYS].some((key) => text.toLowerCase().includes(key));
}

/** The one accepted form: `git`, known options, the shared settings, and none of their keys again. */
function isPinned(word: ts.Node): boolean {
  if (!ts.isArrayLiteralExpression(word.parent)) {
    return false;
  }
  const rest = word.parent.elements.slice(word.parent.elements.findIndex((element) => element === word) + 1);
  for (let next = rest.shift(); next !== undefined; next = rest.shift()) {
    if (ts.isSpreadElement(next)) {
      return ts.isIdentifier(next.expression) && next.expression.text === PINS && !rest.some(namesPinnedKey);
    }
    const text = ts.isStringLiteralLike(next) ? next.text : '';
    if (text === '-C') {
      const path = rest.shift();
      if (path === undefined || ts.isSpreadElement(path)) return false;
    } else if (text !== '--no-optional-locks' && text !== '--no-replace-objects') {
      return false;
    }
  }
  return false;
}

/** What one source holds and no rule accepts, each as one line of text. */
interface Scan {
  readonly git: readonly string[];
  readonly reads: readonly string[];
}

function scanSource(text: string, name = 'source.ts'): Scan {
  const source = ts.createSourceFile(name, text, PARSE_OPTIONS, true);
  const pinsAreShared = importsPins(source);
  const git: string[] = [];
  const reads: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && /^(?:.*\/)?git$/.test(node.text) && !(pinsAreShared && isPinned(node))) {
      const { parent } = node;
      const words = ts.isArrayLiteralExpression(parent) ? parent.elements : [parent];
      git.push(lineOf(words.slice(Math.max(0, words.findIndex((word) => word === node))), source));
    }
    let list: readonly ts.Expression[] = [];
    if (ts.isArrayLiteralExpression(node)) list = node.elements;
    else if (ts.isCallExpression(node) && node.arguments.length >= 2) list = node.arguments;
    const words = list.filter(ts.isStringLiteralLike).map((element) => element.text);
    if (words.some((word) => HISTORY_COMMANDS.has(word)) && !words.includes(OPTION)) {
      reads.push(lineOf(list, source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { git, reads };
}

/** Every product source in the folders with what it holds. A folder without them leaves every row without its text. */
function scanFolders(): ReadonlyMap<string, Scan> {
  return new Map(FOLDERS.flatMap(([folder, prefix]) =>
    readdirSync(folder, { recursive: true, encoding: 'utf8' })
      .map((path) => path.replaceAll('\\', '/'))
      .filter((path) => /(?<!\.test|\.d)\.tsx?$/.test(path) && !path.split('/').includes('__tests__'))
      .map((file) => [prefix + file, scanSource(readFileSync(join(folder, file), 'utf8'), file)] as const)));
}

/** One accepted text of one file, and why it stands. */
type Row = readonly [file: string, text: string, reason: string];

const SNAPSHOT = 'InvariantSnapshotAdapter.adapter.ts';
const WORKSPACE = 'WorkspaceAdapter.adapter.ts';
const OWN_LIST = 'its own list of fixed settings stands in the same file';
const LIST_ONLY = 'lists refs or worktrees, reads no history and no index';
const REWRITTEN = 'runs only through removalActivityExecutor, which puts the shared settings in';
const NO_COMMAND = 'compares or lists the word, runs nothing';
const NAME_ONLY = 'resolves one name to a commit id, reads no history and no index';
const OWN_PREFIX =
  'git --no-replace-objects -c core.pager=cat -c core.fsmonitor=false -c core.hooksPath=/dev/null ' +
  '-c core.attributesFile=/dev/null -c protocol.allow=never -C';
const REFLOG = 'git -C worktreePath reflog show -1 --date=iso-strict --format=%gD HEAD';

const ALLOWED_GIT: readonly Row[] = [
  ['ArchiveBundleAdapter.adapter.ts', 'git --no-optional-locks -c core.hooksPath=/dev/null -c core.fsmonitor=false', OWN_LIST],
  ['BriefAuthoringAdapter.adapter.ts', OWN_PREFIX, OWN_LIST],
  ['PinnedCommitReadAdapter.adapter.ts', OWN_PREFIX, OWN_LIST],
  ['RepositoryFactsAdapter.adapter.ts', OWN_PREFIX, OWN_LIST],
  ['LaneDiffCheckAdapter.adapter.ts', 'git --no-replace-objects -C worktreePath ...GIT_CONFIG_ARGS ...argv', OWN_LIST],
  ['LaneEditSaveAdapter.adapter.ts', 'git ...GIT_CONFIG_ARGS -C dir ...args', OWN_LIST],
  ['ProjectProbeAdapter.adapter.ts', 'git ...GIT_HARDENING ...args', OWN_LIST],
  ['WorktreePoolAdapter.adapter.ts', 'git -c core.hooksPath=/dev/null -c protocol.allow=never -c core.fsmonitor=false -c core.pager=cat', OWN_LIST],
  [SNAPSHOT, 'git --no-optional-locks -C o.worktreeClonePath for-each-ref --format=%(refname) `${LANE_BASE_REFS}/`', LIST_ONLY],
  [SNAPSHOT, 'git --no-optional-locks -C o.worktreeClonePath worktree list --porcelain', LIST_ONLY],
  [WORKSPACE, REFLOG, REWRITTEN],
  [WORKSPACE, 'git -C worktreePath rev-parse --git-path index', REWRITTEN],
  [WORKSPACE, "argv[0] === 'git'", NO_COMMAND],
  [WORKSPACE, 'git --no-replace-objects', 'the end of ANCESTRY_GIT_PREFIX; ancestryGitArgv adds the shared settings behind it'],
  ['LaneArchiveAdapter.adapter.ts', "pinned.indexOf('git')", NO_COMMAND],
  [
    'GateSequence.helper.ts',
    'git head i id j k key kk mac mdead mrun mstart n now pf pfile ps py py3 rc ref root runid sdir secs seq st sup tail ' +
      "tmo want worktree wrapper ...Array.from({ length: SEQUENCE_MAX_COMMANDS }, (_, index) => 'k' + String(index))",
    NO_COMMAND,
  ],
  [`${CLI}composition/subprocess.ts`, 'git -C worktreePath rev-parse HEAD', NAME_ONLY],
  [
    `${CLI}composition/subprocess.ts`,
    "execFile('git', [...args], { encoding: 'utf8', timeout, env }, (error, stdout) => { if (error === null) { " +
      'resolve(String(stdout).trim()); return; } reject(error); })',
    'fetches and pushes as well, which the settings of a local read do not allow; it reads commits as they were recorded',
  ],
  [`${CLI}conductor-release-due.ts`, 'git -C checkout rev-parse --verify refs/remotes/origin/main^{commit}', NAME_ONLY],
  [`${CLI}init.ts`, 'shelf !== "git"', NO_COMMAND],
  [`${CLI}init.ts`, 'shelf === "git"', NO_COMMAND],
];

const SHARED = 'the caller puts the shared settings in front; they switch the signature output off';
const BLOB = 'a blob is shown, no commit is shown';
const SYSTEMCTL = 'systemctl show, not git';
const SUBCOMMAND = 'a subcommand of the application itself, not git';

const ALLOWED_READS: readonly Row[] = [
  [WORKSPACE, REFLOG, SHARED],
  [WORKSPACE, 'show -s --format=%P HEAD', SHARED],
  [WORKSPACE, 'show -s --format=%B HEAD', SHARED],
  [WORKSPACE, 'show stage + barrel', BLOB],
  ['LaneArchiveAdapter.adapter.ts', 'log -p -m --no-ext-diff --no-textconv --no-color `--output=${log}` expectedHead `^${DEFAULT_REF}`', SHARED],
  [
    'NamedBreakRun.helper.ts',
    'env ...RECORDED_OBJECTS_GIT_ENV_VARS git -C options.worktreePath ...CLONE_GIT_CONFIG_PINS show --no-textconv `${headSha}:${spec.ownedFile}`',
    BLOB,
  ],
  [SNAPSHOT, 'systemctl --user show o.driverUnitName --property=ActiveState,NRestarts', SYSTEMCTL],
  ['ScheduledJobsProbe.helper.ts', "...manager('systemctl', scope) show --no-pager -p PROPERTIES -- ...asked", SYSTEMCTL],
  [`${CLI}conductor-mutation-proof.ts`, 'systemctl --user show -p ActiveState -p Description SERVICE_NAME', SYSTEMCTL],
  [`${CLI}commands/payload.ts`, 'show answer acknowledge wait', SUBCOMMAND],
  [`${CLI}commands/questions.ts`, 'p show', SUBCOMMAND],
  [`${CLI}projects.ts`, 'tokens show io', SUBCOMMAND],
  [`${CLI}seats.ts`, 'show new Map([["json", false]])', SUBCOMMAND],
];

function differencesOf(scans: ReadonlyMap<string, Scan>, kind: keyof Scan, rows: readonly Row[]): string[] {
  const found = new Set([...scans].flatMap(([file, scan]) => scan[kind].map((text) => `${file}: ${text}`)));
  const allowed = new Set(rows.map(([file, text]) => `${file}: ${text}`));
  return [
    ...[...found].filter((place) => !allowed.has(place)).map((place) => `not accepted: ${place}`),
    ...[...allowed].filter((place) => !found.has(place)).map((place) => `row without its text: ${place}`),
  ].sort();
}

const IMPORT = `import { ${PINS} } from './GitClonePinning.helper.js';\n`;
const gitIn = (code: string, head = IMPORT): readonly string[] => scanSource(head + code).git;

describe('git calls in the adapters and the application', () => {
  it('accepts every git word and every history read of the real sources, and has no row without its text', () => {
    const scans = scanFolders();
    const differences = [...differencesOf(scans, 'git', ALLOWED_GIT), ...differencesOf(scans, 'reads', ALLOWED_READS)];
    expect(differences, differences.join('\n')).toEqual([]);
    expect(scans.get('ReadyUnitSourceAdapter.adapter.ts')).toEqual({ git: [], reads: [] });
  }, SCAN_LIMIT_MS);

  it('names the file and the text of a new call, of a changed call and of a row whose call is gone', () => {
    const rows: readonly Row[] = [['a.ts', 'git status', 'known']];
    const scan = (...git: string[]) => new Map([['a.ts', { git, reads: [] }]]);
    expect(differencesOf(scan('git status'), 'git', rows)).toEqual([]);
    expect(differencesOf(scan('git status', 'git log'), 'git', rows)).toEqual(['not accepted: a.ts: git log']);
    expect(differencesOf(scan('git status -s'), 'git', rows)).toEqual(['not accepted: a.ts: git status -s', 'row without its text: a.ts: git status']);
    expect(differencesOf(new Map(), 'git', rows)).toEqual(['row without its text: a.ts: git status']);
  });

  it('the shared settings switch the signature output off', () => {
    expect(CLONE_GIT_CONFIG_PINS[CLONE_GIT_CONFIG_PINS.indexOf('log.showSignature=false') - 1]).toBe('-c');
  });

  it.each([
    "run(pinnedLocalGitArgv(repo, ['rev-parse', 'HEAD']));",
    "run(['git', ...CLONE_GIT_CONFIG_PINS, 'log']);",
    "run(['env', 'X=1', 'git', '-C', repo, ...CLONE_GIT_CONFIG_PINS, 'rev-parse', 'HEAD']);",
    "run(['env', ...SETTINGS, 'git', '--no-optional-locks', '-C', repo, ...CLONE_GIT_CONFIG_PINS, '-c', 'protocol.allow=never', ...args]);",
  ])('accepts %s', (code) => {
    expect(gitIn(code)).toEqual([]);
  });

  it.each([
    ['a plain list', "run(['git', '-C', repo, 'rev-parse', 'HEAD']);"],
    ['an env list', "run(['env', 'git', '-C', repo, 'log', 'HEAD']);"],
    ['an env list with a variable', "run(['env', 'X=1', 'git', '-C', repo, 'log', 'HEAD']);"],
    ['an env list with an option', "run(['env', '--chdir=/tmp', 'git', 'log', 'HEAD']);"],
    ['settings in front of git', "run(['env', ...CLONE_GIT_CONFIG_PINS, 'git', 'log']);"],
    ['settings behind the subcommand', "run(['git', '-C', repo, 'log', ...CLONE_GIT_CONFIG_PINS]);"],
    ['settings taken as the path', "run(['git', '-C', ...CLONE_GIT_CONFIG_PINS, 'log']);"],
    ['a path and no settings', "run(['git', '-C', repo]);"],
    ['an unknown list first', "run(['git', ...args, ...CLONE_GIT_CONFIG_PINS, 'log']);"],
    ['an unknown value first', "run(['git', option, ...CLONE_GIT_CONFIG_PINS, 'log']);"],
    ['another list of settings', "run(['git', ...OTHER_PINS, 'log']);"],
    ['a pinned setting given again', "run(['git', ...CLONE_GIT_CONFIG_PINS, '-c', 'log.showsignature=true', 'log']);"],
    ['a pinned setting given again by a template', "run(['git', ...CLONE_GIT_CONFIG_PINS, '-c', `core.hooksPath=${dir}`, 'log']);"],
    ['a file with settings', "run(['git', ...CLONE_GIT_CONFIG_PINS, '-c', 'include.path=/tmp/x', 'log']);"],
    ['a file with settings by a template', "run(['git', ...CLONE_GIT_CONFIG_PINS, '-c', `Include.Path=${file}`, 'log']);"],
    ['a file with settings on a condition', "run(['git', ...CLONE_GIT_CONFIG_PINS, '-c', 'includeIf.gitdir:/.path=/tmp/x', 'log']);"],
    ['a second git word without settings', "run(['git', ...CLONE_GIT_CONFIG_PINS, 'x', 'git', 'log']);"],
    ['a full path', "run(['/usr/bin/git', 'log']);"],
    ['a template literal', 'run([`git`, "log"]);'],
    ['a cast', "run(['git' as string, ...CLONE_GIT_CONFIG_PINS, 'log']);"],
    ['a constant', "const program = 'git'; run([program, 'log']);"],
    ['a call argument', "execFile('git', ['log']);"],
    ['a choice', "run([flag ? 'git' : 'true', 'log']);"],
    ['a local list with the shared name', "const CLONE_GIT_CONFIG_PINS = []; run(['git', ...CLONE_GIT_CONFIG_PINS, 'log']);"],
  ])('reports %s', (_name, code) => {
    expect(gitIn(code)).toHaveLength(1);
  });

  it('reports the shared name when it is not imported from the shared source', () => {
    const code = "run(['git', ...CLONE_GIT_CONFIG_PINS, 'log']);";
    expect(gitIn(code, '')).toHaveLength(1);
    expect(gitIn(code, `import { ${PINS} } from './other.js';\n`)).toHaveLength(1);
    expect(gitIn(code, `import { OTHER as ${PINS} } from './GitClonePinning.helper.js';\n`)).toHaveLength(1);
  });

  it.each([
    ["const argv = ['git', 'log', '--first-parent', 'origin/main'];", 1],
    ["const argv = ['git', 'log', '--no-show-signature', '--first-parent', 'origin/main'];", 0],
    ["run('git', 'log', '--format=%s', commit);", 1],
    ["run('git', 'log', '--no-show-signature', '--format=%s', commit);", 0],
    ["const argv = ['git', '-C', path, 'reflog', 'show', '-1', '--format=%gD', 'HEAD'];", 1],
    ["const argv = ['systemctl', '--user', 'show', unit];", 1],
    ["const argv = ['git', 'status', '--porcelain'];", 0],
    ["run('show');", 0],
  ])('counts the history reads without the option in %s', (code, count) => {
    expect(scanSource(code).reads).toHaveLength(count);
  });
});
