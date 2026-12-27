/**
 * The covered-committed-path question against real git, a real `sh` and real files: names are passed as data, and the
 * answer is one of three words.
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { readCommittedPathCover } from '../CommittedPathCover.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const execFileAsync = promisify(execFile);
const createdDirs = new Set<string>();

afterAll(async () => {
  await Promise.all([...createdDirs].map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

async function git(repoPath: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', ['-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', ...args], {
    cwd: repoPath,
  });
}

async function createRepo(files: readonly string[]): Promise<string> {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-cover-'));
  createdDirs.add(repoPath);
  await git(repoPath, ['init']);
  for (const file of files) {
    await fs.mkdir(path.dirname(path.join(repoPath, file)), { recursive: true });
    await fs.writeFile(path.join(repoPath, file), 'content\n', 'utf8');
  }
  await git(repoPath, ['add', '-A']);
  await git(repoPath, ['commit', '--allow-empty', '-m', 'files']);
  return repoPath;
}

const NAMES = ['with space', 'new\nline', 'quo"te\'s', '-n', '!', 'st*r', 'ünï-日本'];

describe('readCommittedPathCover', () => {
  it.each(NAMES)('asks about a file and a folder named %j', { timeout: 20000 }, async (name) => {
    const repoPath = await createRepo([name, `in/${name}/file`]);
    const executor = new LocalExecutor();
    expect(await readCommittedPathCover(executor, repoPath)).toBe('none');

    await fs.rm(path.join(repoPath, name));
    await fs.mkdir(path.join(repoPath, name));
    expect(await readCommittedPathCover(executor, repoPath)).toBe('covered');

    await fs.rm(path.join(repoPath, name), { recursive: true });
    await fs.rm(path.join(repoPath, 'in', name), { recursive: true });
    expect(await readCommittedPathCover(executor, repoPath)).toBe('none');
    await fs.writeFile(path.join(repoPath, 'in', name), 'a file\n', 'utf8');
    expect(await readCommittedPathCover(executor, repoPath)).toBe('covered');
  });

  it('answers none when no file is committed', { timeout: 20000 }, async () => {
    const repoPath = await createRepo([]);
    expect(await readCommittedPathCover(new LocalExecutor(), repoPath)).toBe('none');
  });

  it('passes the paths as input and no path but the worktree as an argument', { timeout: 20000 }, async () => {
    const repoPath = await createRepo(['folder-name/file-name']);
    const commands: string[][] = [];
    const inputs: string[] = [];
    const recording: CommandExecutorPort = {
      run: async (argv, options) => {
        commands.push([...argv]);
        if (options?.input !== undefined) inputs.push(options.input);
        return new LocalExecutor().run(argv, options);
      },
    };
    expect(await readCommittedPathCover(recording, repoPath)).toBe('none');
    expect(commands.flat().filter((argument) => /folder-name|file-name/.test(argument))).toEqual([]);
    expect(commands.at(-1)?.at(-1)).toBe(repoPath);
    expect(inputs).toEqual(['t/folder-name\0f/folder-name/file-name\0']);
  });

  it('answers with its own word, whatever the probe prints', async () => {
    const printing: CommandExecutorPort = {
      run: async () => ({ exitCode: 0, signal: null, stdout: 'some/path\n', stderr: '' }),
    };
    expect(await readCommittedPathCover(printing, '/worktree')).toBe('covered');
  });
});
