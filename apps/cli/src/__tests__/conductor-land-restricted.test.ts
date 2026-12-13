import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import type { ConductorCliOptions } from '../conductor.js';
import { landCommand } from '../conductor-land.js';
import {
  createLandRestrictedPathsReader,
  readRestrictedPathsFile,
  RESTRICTED_MAX_BYTES,
} from '../conductor-land-restricted.js';
import type { CliIo } from '../index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'land-restricted-'));
  dirs.push(dir);
  return dir;
};
const fileWith = (body: string | Buffer): string => {
  const file = join(tempDir(), 'restricted.txt');
  writeFileSync(file, body);
  return file;
};
const reasonOf = async (file: string | undefined) => {
  const read = await readRestrictedPathsFile(file);
  return read.ok ? read.paths : read.reason;
};

describe('restricted paths file reader', () => {
  it('reads literal roots, drops comments and blanks, normalises and collapses duplicates', async () => {
    const file = fileWith('# private list\n\nsecurity/keys\nsecurity/keys/\nops//deploy\n\n# end\n');
    expect(await reasonOf(file)).toEqual(['security/keys', 'ops/deploy']);
  });

  it.each([
    ['trailing space', 'a/b \n'],
    ['leading space', ' a/b\n'],
    ['whitespace-only line', '   \na/b\n'],
    ['inner space', 'security/ keys\n'],
    ['inner tab', 'security/\tkeys\n'],
    ['no-break space', 'security/\u00a0keys\n'],
    ['C1 control', 'security/\u0085keys\n'],
    ['line separator', 'security/\u2028keys\n'],
    ['paragraph separator', 'security/\u2029keys\n'],
    ['CRLF', 'a/b\r\nc/d\r\n'],
    ['BOM-prefixed first line', '\uFEFFa/b\n'],
    ['backslash', 'a\\b\n'],
    ['dot segment', './a\n'],
    ['dot-dot segment', 'a/../b\n'],
    ['glob star', 'a/*\n'],
    ['glob question', 'a/?\n'],
    ['glob bracket', 'a/[x]\n'],
    ['absolute', '/abs\n'],
    ['slashes only', '//\n'],
    ['control character', 'a\tb\n'],
    ['over-long entry', `${'a'.repeat(513)}\n`],
  ])('refuses the whole file for %s', async (_name, body) => {
    expect(await reasonOf(fileWith(body))).toBe('restricted-entry-invalid');
  });

  it('never answers an empty list', async () => {
    expect(await reasonOf(fileWith('# only a comment\n\n'))).toBe('restricted-empty');
    expect(await reasonOf(fileWith('\n'))).toBe('restricted-empty');
  });

  it('refuses unset, relative, NUL, missing, symlinked, directory, FIFO, oversize, empty, NUL-byte and invalid-utf8 files', async () => {
    expect(await reasonOf(undefined)).toBe('restricted-file-unset');
    expect(await reasonOf('relative.txt')).toBe('restricted-file-invalid');
    expect(await reasonOf('/tmp/a\0b')).toBe('restricted-file-invalid');
    const dir = tempDir();
    expect(await reasonOf(join(dir, 'missing.txt'))).toBe('restricted-io-error');
    const target = join(dir, 'target.txt');
    writeFileSync(target, 'a/b\n');
    symlinkSync(target, join(dir, 'link.txt'));
    expect(await reasonOf(join(dir, 'link.txt'))).toBe('restricted-not-regular');
    mkdirSync(join(dir, 'sub'));
    expect(await reasonOf(join(dir, 'sub'))).toBe('restricted-not-regular');
    // A real file under a symlinked parent is refused, as is a trailing slash.
    const real = tempDir();
    writeFileSync(join(real, 'list.txt'), 'a/b\n');
    symlinkSync(real, join(dir, 'parent-link'));
    expect(await reasonOf(join(dir, 'parent-link', 'list.txt'))).toBe('restricted-not-regular');
    expect(await reasonOf(`${join(real, 'list.txt')}/`)).toBe('restricted-file-invalid');
    execFileSync('mkfifo', [join(dir, 'fifo')]);
    expect(await reasonOf(join(dir, 'fifo'))).toBe('restricted-not-regular');
    expect(await reasonOf(fileWith(Buffer.alloc(RESTRICTED_MAX_BYTES + 1, 0x61)))).toBe('restricted-too-large');
    expect(await reasonOf(fileWith(''))).toBe('restricted-unreadable');
    expect(await reasonOf(fileWith(Buffer.from('a/b\n\0')))).toBe('restricted-unreadable');
    expect(await reasonOf(fileWith(Buffer.from([0xff, 0xfe, 0x0a])))).toBe('restricted-unreadable');
  });

  it('caps the entry count', async () => {
    const many = Array.from({ length: 1025 }, (_, index) => `root${index}`).join('\n');
    expect(await reasonOf(fileWith(many))).toBe('restricted-too-many');
    const ok = Array.from({ length: 1024 }, (_, index) => `root${index}`).join('\n');
    expect(await readRestrictedPathsFile(fileWith(ok))).toMatchObject({ ok: true });
  });

  it('reads the file on every call and rejects with only a fixed code', async () => {
    const file = fileWith('one/root\n');
    const reader = createLandRestrictedPathsReader({ file, singleRepository: true });
    expect(await reader()).toEqual(['one/root']);
    writeFileSync(file, 'two/root\n');
    expect(await reader()).toEqual(['two/root']);
    writeFileSync(file, 'secret-entry/*\n');
    await expect(reader()).rejects.toThrow(/^restricted-entry-invalid$/);
    rmSync(file);
    await expect(reader()).rejects.toThrow(/^restricted-io-error$/);
    await expect(createLandRestrictedPathsReader({ file, singleRepository: false })()).rejects.toThrow(/^restricted-repository-scope$/);
  });
});

describe('restricted paths through the command', () => {
  const NOW = '2026-12-12T11:00:00.000Z';
  const HEAD = 'a'.repeat(40);
  const ARGS = ['adopt', '--pr', '12', '--tier', '1', '--adopter', 'orchestrator', '--dry-run'];
  const META = { labels: ['tier:1'], isDraft: false, headBranch: 'helper/x', baseBranch: 'main', isForkPullRequest: false };
  const RECEIPT = { outcome: 'found', headLinePresent: true, receiptDigest: null, receiptKind: null, receiptModelFamily: null };
  const CARRY = (paths: string[]) => ({ outcome: 'found', reviewedHeadOid: HEAD, carry: 'reviewed-head', reviewedPaths: paths });

  const putSpy = vi.fn();
  const run = async (file: string | undefined, paths: string[], repositories = 1, flag: '--dry-run' | '--shadow' = '--dry-run') => {
    const policyReads = vi.fn(async () => ({
      outcome: 'known', policyRevision: 'r', daemon: {},
      repositories: Array.from({ length: repositories }, (_, index) => ({ owner: 'example', repo: index === 0 ? 'example' : `other${index}` })),
    }));
    const runtime = {
      installation: { forge: { mode: 'github', owner: 'example', repo: 'example' } },
      daemon: { mergePolicy: { readMergePolicy: policyReads }, killallTrainPause: { read: async () => ({ status: 'clear' }) } },
      conductor: { halt: { read: async () => ({ state: 'clear', record: null }) } },
    } as unknown as FleetCliRuntime;
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
    const options: ConductorCliOptions = { now: () => NOW, stateDir: tempDir() };
    const code = await landCommand([...ARGS.slice(0, -1), flag], io, runtime, options, {
      meta: { read: async () => ({ outcome: 'found', meta: META }) },
      receipt: { read: async () => RECEIPT as never },
      carry: { read: async () => CARRY(paths) as never },
      repository: { read: async () => ({ status: 'missing' as const }), put: putSpy } as never,
      env: file === undefined ? {} : { FLEET_LAND_RESTRICTED_PATHS_FILE: file },
    });
    return { code, text: out.join(''), err: err.join(''), policyReads };
  };

  it('with receipt and carry injected, the default reader still resolves the repository scope', async () => {
    const result = await run(fileWith('security/keys\n'), ['src/a.ts'], 2);
    expect(result.policyReads).toHaveBeenCalled();
    expect(result.code).toBe(1);
    expect(JSON.parse(result.text)).toEqual({ outcome: 'refused', reason: 'invalid-input', wrote: false });
  });

  it('a missing file is a refusal, never nothing restricted', async () => {
    const result = await run(join(tempDir(), 'missing.txt'), ['src/a.ts']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.text)).toEqual({ outcome: 'refused', reason: 'invalid-input', wrote: false });
  });

  it('a symlink loop in the path is restricted-not-regular, and the land command still refuses', async (context) => {
    const dir = tempDir();
    try {
      symlinkSync(join(dir, 'self'), join(dir, 'self'));
      symlinkSync(join(dir, 'b'), join(dir, 'a'));
      symlinkSync(join(dir, 'a'), join(dir, 'b'));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EPERM' && code !== 'ENOSYS' && code !== 'EACCES') throw error;
      context.skip(); // a platform or account that cannot make symlinks
      return;
    }
    putSpy.mockClear();
    for (const file of [join(dir, 'self'), join(dir, 'a'), join(dir, 'a', 'list.txt')]) {
      expect(await reasonOf(file)).toBe('restricted-not-regular');
      const result = await run(file, ['src/a.ts']);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.text)).toEqual({ outcome: 'refused', reason: 'invalid-input', wrote: false });
      expect(putSpy).not.toHaveBeenCalled(); // refused with no write
    }
    // Any other failure to resolve the path stays an io error, and also refuses.
    expect(await reasonOf(join(dir, 'missing.txt'))).toBe('restricted-io-error');
  });

  it('a shadow adoption with an invalid entry refuses, writes nothing and prints no entry text', async () => {
    const policy = { outcome: 'known', policyRevision: 'r', daemon: {}, repositories: [{ owner: 'example', repo: 'example', landAdoption: 'shadow' }] };
    const file = fileWith('secret/ root\n');
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
    const runtime = {
      installation: { forge: { mode: 'github', owner: 'example', repo: 'example' } },
      daemon: { mergePolicy: { readMergePolicy: async () => policy }, killallTrainPause: { read: async () => ({ status: 'clear' }) } },
      conductor: { halt: { read: async () => ({ state: 'clear', record: null }) } },
    } as unknown as FleetCliRuntime;
    putSpy.mockClear();
    const code = await landCommand([...ARGS.slice(0, -1), '--shadow'], io, runtime, { now: () => NOW, stateDir: tempDir() }, {
      meta: { read: async () => ({ outcome: 'found', meta: META }) },
      receipt: { read: async () => RECEIPT as never },
      carry: { read: async () => CARRY(['src/a.ts']) as never },
      repository: { read: async () => ({ status: 'missing' as const }), put: putSpy } as never,
      env: { FLEET_LAND_RESTRICTED_PATHS_FILE: file },
    });
    expect(code).toBe(1);
    expect(JSON.parse(out.join(''))).toEqual({ outcome: 'refused', reason: 'invalid-input', wrote: false });
    expect(putSpy).not.toHaveBeenCalled();
    expect(out.join('') + err.join('')).not.toMatch(/secret|root/);
  });

  it('a valid list that touches nothing lets the adoption through; a touched root refuses', async () => {
    const file = fileWith('security/keys\n');
    const clean = await run(file, ['src/a.ts']);
    expect(clean.code).toBe(0);
    expect(JSON.parse(clean.text)).toEqual({ outcome: 'verdict', ok: true, wrote: false });
    const touched = await run(file, ['security/keys/id.pem']);
    expect(touched.code).toBe(1);
    expect(touched.text).toContain('owner-ok-missing');
    expect(touched.text + touched.err).not.toContain('security/keys');
  });
});
