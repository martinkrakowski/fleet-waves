import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { AttemptArtifactAdapter } from '../AttemptArtifactAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const PROSE = 'a "quoted" line with $HOME, `ticks` and a back\\slash';
const MANIFEST = '{"k":"v"}';
const NAMES = ['brief.md', 'brief-manifest.json'];
const LANE_REFUSAL = { outcome: 'refused', reason: 'the lane folder is not a plain folder' };

let base: string;
let worktree: string;
let outside: string;
let lane: string;

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'brief-placement-')));
  worktree = path.join(base, 'wt');
  outside = path.join(base, 'outside');
  lane = path.join(worktree, '.lane');
  await fs.mkdir(worktree);
  await fs.mkdir(outside);
  execFileSync('git', ['init', '-q', worktree], { timeout: 20_000 });
  await fs.writeFile(path.join(worktree, '.gitignore'), '.lane\n');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

function place(executor: CommandExecutorPort = new LocalExecutor()) {
  return new AttemptArtifactAdapter({ executor }).placeFrozenBrief({
    attemptId: 'att-1',
    worktreePath: worktree,
    proseMarkdown: PROSE,
    manifestJson: MANIFEST,
  });
}

function read(relativePath: string) {
  return new AttemptArtifactAdapter({ executor: new LocalExecutor() }).readBriefFile(worktree, relativePath);
}

describe('frozen brief placement', () => {
  it('places the exact bytes', async () => {
    expect((await place()).outcome).toBe('placed');

    expect(await fs.readFile(path.join(lane, 'brief.md'))).toEqual(Buffer.from(PROSE));
    expect(await fs.readFile(path.join(lane, 'brief-manifest.json'))).toEqual(Buffer.from(MANIFEST));
    expect((await fs.readdir(lane)).sort()).toEqual(['brief-manifest.json', 'brief.md']);
    expect(await read('.lane/brief.md')).toBe(PROSE);
  });

  it('refuses a lane folder that is not a plain folder and writes nothing', async () => {
    await fs.symlink(outside, lane);
    expect(await place()).toEqual(LANE_REFUSAL);
    expect(await fs.readdir(outside)).toEqual([]);

    await fs.rm(lane);
    await fs.writeFile(lane, 'kept');
    expect(await place()).toEqual(LANE_REFUSAL);
    expect(await fs.readFile(lane, 'utf8')).toBe('kept');
  });

  it('refuses a lane folder that changes after the first check and writes nothing', async () => {
    const local = new LocalExecutor();
    const swapping: CommandExecutorPort = {
      run: async (argv, options) => {
        const result = await local.run(argv, options);
        if (argv.at(-1) === '.lane/brief-manifest.json') await fs.symlink(outside, lane);
        return result;
      },
    };

    expect(await place(swapping)).toEqual(LANE_REFUSAL);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('replaces a non-regular entry at the brief name and leaves other files as they were', async () => {
    const otherFile = path.join(outside, 'other.txt');
    const otherFolder = path.join(outside, 'folder');
    await fs.writeFile(otherFile, 'kept');
    await fs.mkdir(otherFolder);
    await fs.mkdir(lane);

    for (const target of [otherFile, otherFolder, path.join(outside, 'absent')]) {
      for (const name of NAMES) {
        await fs.rm(path.join(lane, name), { force: true });
        await fs.symlink(target, path.join(lane, name));
      }
      expect((await place()).outcome).toBe('placed');
      for (const name of NAMES) {
        expect((await fs.lstat(path.join(lane, name))).isFile()).toBe(true);
      }
      expect(await fs.readFile(path.join(lane, 'brief.md'), 'utf8')).toBe(PROSE);
      expect(await fs.readFile(otherFile, 'utf8')).toBe('kept');
      expect(await fs.readdir(otherFolder)).toEqual([]);
      expect((await fs.readdir(outside)).sort()).toEqual(['folder', 'other.txt']);
    }

    // A second name of another file: writing into the entry would change that file too.
    await fs.rm(path.join(lane, 'brief.md'));
    await fs.link(otherFile, path.join(lane, 'brief.md'));
    expect((await place()).outcome).toBe('placed');
    expect(await fs.readFile(path.join(lane, 'brief.md'), 'utf8')).toBe(PROSE);
    expect(await fs.readFile(otherFile, 'utf8')).toBe('kept');
  });

  it('refuses a folder at a brief name and leaves no temporary file', async () => {
    await fs.mkdir(path.join(lane, 'brief.md'), { recursive: true });

    expect(await place()).toEqual(LANE_REFUSAL);
    expect(await fs.readdir(lane)).toEqual(['brief.md']);
    expect(await fs.readdir(path.join(lane, 'brief.md'))).toEqual([]);
  });

  it('a failed write leaves no temporary file', async () => {
    const shims = path.join(base, 'shims');
    await fs.mkdir(shims);
    await fs.writeFile(path.join(shims, 'cat'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${shims}${path.delimiter}${process.env.PATH ?? ''}`);

    const result = await place();

    expect(result).toMatchObject({ outcome: 'refused', reason: expect.stringContaining('Unable to place brief prose') });
    expect(await fs.readdir(lane)).toEqual([]);
  });

  it('runs one folder check, two ignore checks and one write for each file on the recorded host', async () => {
    const calls: string[] = [];
    const adapter = new AttemptArtifactAdapter({
      executorForRecordedHost: () => ({
        ok: true,
        executor: {
          run: async (argv) => {
            calls.push(argv[0] ?? '');
            return { exitCode: 0, signal: null, stdout: '', stderr: '' };
          },
        },
      }),
    });

    await adapter.placeFrozenBrief({
      attemptId: 'att-1',
      worktreePath: '/wt',
      proseMarkdown: PROSE,
      manifestJson: MANIFEST,
      recordedHost: {
        kind: 'opencode',
        hostName: 'lane-host',
        remotePort: null,
        host: null,
        agent: null,
        model: null,
        variant: null,
      },
    });

    expect(calls).toEqual(['sh', 'git', 'git', 'sh', 'sh']);
  });

  it('reads a brief only from a regular file', async () => {
    await fs.mkdir(path.join(lane, 'folder'), { recursive: true });
    await fs.writeFile(path.join(outside, 'brief.md'), 'other bytes');
    await fs.symlink(path.join(outside, 'brief.md'), path.join(lane, 'linked.md'));
    await fs.symlink(path.join(outside, 'brief.md'), path.join(worktree, 'linked.md'));
    await fs.writeFile(path.join(lane, 'plain.md'), 'plain');
    execFileSync('mkfifo', [path.join(lane, 'pipe.md')], { timeout: 20_000 });

    await expect(read('.lane/linked.md')).rejects.toThrow('the brief path is a link');
    await expect(read('linked.md')).rejects.toThrow('the brief path is a link');
    expect(await read('.lane/absent.md')).toBeNull();
    expect(await read('.lane/folder')).toBeNull();
    expect(await read('.lane/pipe.md')).toBeNull();
    expect(await read('.lane/plain.md')).toBe('plain');

    await fs.rm(lane, { recursive: true });
    await fs.symlink(outside, lane);
    await expect(read('.lane/brief.md')).rejects.toThrow('the brief path is a link');
  });
});
