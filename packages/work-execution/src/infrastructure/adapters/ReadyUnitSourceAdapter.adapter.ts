import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  ReadReadyUnitBriefsResult,
  ReadReadyUnitMainResult,
  ReadyUnitSourcePort,
} from '../../application/ports/out/ReadyUnitSourcePort.out-port.js';
import { parseReadyUnitNotes, type ReadyUnitBrief, type ReadyUnitLint } from '../../domain/ready-units.js';
import { pinnedLocalGitArgv } from './GitClonePinning.helper.js';

const DISPATCH = '.dispatch.md';
const UNIT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LINT_LINE = /^(\S+)[ \t]+(\d{1,3})$/;
const MAX_BRIEFS = 4096;
const MAX_FILE_BYTES = 1024 * 1024;
const GIT_OPTIONS = { timeoutMs: 60_000, maxBufferBytes: 64 * 1024 * 1024 } as const;

interface LintResults {
  readonly writtenAtMs: number;
  readonly codes: ReadonlyMap<string, number>;
}

async function readText(file: string): Promise<{ readonly text: string; readonly mtimeMs: number }> {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
    throw new Error('not a readable file of the expected size');
  }
  return { text: await fs.readFile(file, 'utf8'), mtimeMs: stat.mtimeMs };
}

async function readLint(file: string): Promise<LintResults> {
  const { text, mtimeMs } = await readText(file);
  const codes = new Map<string, number>();
  for (const line of text.split(/\r?\n/).map((item) => item.trim())) {
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const match = LINT_LINE.exec(line);
    if (match === null) {
      throw new Error('a lint result line is not "<unit> <exit code>"');
    }
    codes.set(match[1], Number(match[2]));
  }
  return { writtenAtMs: mtimeMs, codes };
}

function lintOf(lint: LintResults | null, unitId: string, changedAtMs: number): ReadyUnitLint {
  const code = lint?.codes.get(unitId);
  if (lint === null || code === undefined) {
    return 'not-run';
  }
  if (changedAtMs > lint.writtenAtMs) {
    return 'older-than-brief';
  }
  return code === 0 ? 'clean' : 'refused';
}

/** Reads the brief folder, the lint result file and one git ref. It writes nothing and never fetches. */
export class ReadyUnitSourceAdapter implements ReadyUnitSourcePort {
  constructor(private readonly options: { readonly commandExecutor: CommandExecutorPort }) {}

  async readBriefs(briefsDirectory: string, lintFile?: string): Promise<ReadReadyUnitBriefsResult> {
    let lint: LintResults | null = null;
    try {
      lint = lintFile === undefined ? null : await readLint(lintFile);
    } catch {
      return { outcome: 'unreadable', source: 'lint' };
    }
    try {
      const names = (await fs.readdir(briefsDirectory)).sort();
      const present = new Set(names);
      const unitIds = names
        .filter((name) => name.endsWith(DISPATCH))
        .map((name) => name.slice(0, -DISPATCH.length))
        .filter((unitId) => UNIT_ID.test(unitId));
      if (unitIds.length > MAX_BRIEFS) {
        return { outcome: 'unreadable', source: 'briefs' };
      }
      const holds = new Map<string, string>();
      for (const name of names) {
        const unitId = /^(.+?)\.(?:HOLD-.*|HELD)$/.exec(name)?.[1];
        if (unitId !== undefined && !holds.has(unitId)) {
          holds.set(unitId, name);
        }
      }
      const briefs: ReadyUnitBrief[] = [];
      for (const unitId of unitIds) {
        const notesName = `${unitId}.notes.md`;
        const notes = present.has(notesName) ? await readText(path.join(briefsDirectory, notesName)) : null;
        const dispatch = await fs.stat(path.join(briefsDirectory, `${unitId}${DISPATCH}`));
        briefs.push({
          unitId,
          notes: notes === null ? null : parseReadyUnitNotes(notes.text),
          holdFile: holds.get(unitId) ?? null,
          lint: lintOf(lint, unitId, Math.max(dispatch.mtimeMs, notes?.mtimeMs ?? 0)),
        });
      }
      return { outcome: 'read', briefs };
    } catch {
      return { outcome: 'unreadable', source: 'briefs' };
    }
  }

  /**
   * The recorded subjects and paths of one ref. Every call goes through the shared pinned helper: the repository's
   * own settings cannot switch a signature program on, and a replace ref cannot put another commit in the place of
   * the recorded one.
   */
  async readMain(checkout: string, ref: string): Promise<ReadReadyUnitMainResult> {
    const git = async (...args: readonly string[]): Promise<string | null> => {
      const result = await this.options.commandExecutor.run(pinnedLocalGitArgv(checkout, args), GIT_OPTIONS);
      return result.exitCode === 0 ? result.stdout : null;
    };
    const commit = (await git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`))?.trim() ?? '';
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      return { outcome: 'unreadable' };
    }
    const log = await git('log', '--no-show-signature', '--format=%s%x1f%b%x1e', commit);
    const tree = await git('ls-tree', '-r', '-z', '--name-only', commit);
    if (log === null || tree === null) {
      return { outcome: 'unreadable' };
    }
    const subjects = log.split('\x1e').flatMap((record) => {
      const [subject = '', body = ''] = record.trim().split('\x1f');
      const title = subject.startsWith('Merge pull request ') ? (body.trim().split('\n')[0]?.trim() ?? '') : '';
      return [subject, title].filter((line) => line !== '');
    });
    return { outcome: 'read', commit, subjects, paths: new Set(tree.split('\0').filter((name) => name !== '')) };
  }
}
