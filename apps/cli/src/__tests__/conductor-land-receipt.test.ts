import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdoptLandingUseCase } from '@fleet/work-execution';

import { createLandReceiptHeadPort, LAND_RECEIPT_MAX_BYTES, readReceiptFile } from '../conductor-land-receipt.js';

/**
 * The fs seam for the receipt read: `open` is wrapped so one failure can be
 * armed for the next call — an open that rejects with a code of its own, or a
 * handle whose `stat` throws. Every other call is the real
 * `node:fs/promises` open, so the rest of this file keeps the real
 * filesystem behaviour.
 */
const armedOpenFailure = vi.hoisted(() => ({ kind: 'none' as 'none' | 'open-error' | 'stat-throws' }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      if (armedOpenFailure.kind === 'open-error') {
        armedOpenFailure.kind = 'none';
        throw Object.assign(new Error('injected open failure'), { code: 'EIO' });
      }
      const handle = await actual.open(...args);
      if (armedOpenFailure.kind !== 'stat-throws') return handle;
      armedOpenFailure.kind = 'none';
      return {
        stat: async () => {
          throw new Error('injected stat failure');
        },
        read: handle.read.bind(handle),
        close: handle.close.bind(handle),
      } as unknown as Awaited<ReturnType<typeof actual.open>>;
    },
  };
});

/** Whether the host's own permissions can refuse an open (a root host reads everything). */
const uid = process.getuid?.();
const canRefuseByMode = uid !== undefined && uid !== 0;

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const KEY = { repositoryDigest: 'c'.repeat(64), pullRequest: 7 };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'land-receipt-'));
  dirs.push(dir);
  return dir;
};
const reasonOf = async (dir: string | undefined) => {
  const answer = await createLandReceiptHeadPort({ dir, singleRepository: true }).read({ key: KEY, headOid: HEAD });
  return answer.outcome === 'unavailable' ? answer.reason : answer;
};

describe('receipt head port', () => {
  it('finds the exact Head line, returns a 64-hex digest, kind and a null family without a Family line, and no text', async () => {
    const dir = tempDir();
    const body = `A receipt with prose naming ${HEAD} in a sentence\nHead: ${HEAD}\n`;
    writeFileSync(join(dir, 'receipt-7'), body);
    const answer = await createLandReceiptHeadPort({ dir, singleRepository: true }).read({ key: KEY, headOid: HEAD });
    expect(answer).toEqual({
      outcome: 'found',
      headLinePresent: true,
      receiptDigest: createHash('sha256').update(body).digest('hex'),
      receiptKind: 'premerge-file',
      receiptModelFamily: null,
    });
    expect(JSON.stringify(answer)).not.toContain('prose');
  });

  it('does not count a head only in prose, a short sha, a differing head or a trailing character', async () => {
    const dir = tempDir();
    for (const body of [`prose ${HEAD}\n`, `Head: ${HEAD.slice(0, 7)}\n`, `Head: ${OTHER}\n`, `Head: ${HEAD}x\n`, `head: ${HEAD}\n`, `Head: ${HEAD}\r\n`]) {
      writeFileSync(join(dir, 'receipt-7'), body);
      expect(await reasonOf(dir)).toMatchObject({ outcome: 'found', headLinePresent: false });
    }
  });

  it('answers found with no receipt when the file is absent', async () => {
    expect(await reasonOf(tempDir())).toEqual({
      outcome: 'found', headLinePresent: false, receiptDigest: null, receiptKind: null, receiptModelFamily: null,
    });
  });

  it('refuses an unset, relative or symlinked directory', async () => {
    expect(await reasonOf(undefined)).toBe('receipt-dir-unset');
    expect(await reasonOf('relative/dir')).toBe('receipt-dir-invalid');
    expect(await reasonOf(join(tempDir(), 'missing'))).toBe('receipt-dir-invalid');
    const real = tempDir();
    const link = join(tempDir(), 'link');
    symlinkSync(real, link);
    writeFileSync(join(real, 'receipt-7'), `Head: ${HEAD}\n`);
    expect(await reasonOf(link)).toBe('receipt-dir-invalid');
    expect(await reasonOf(`${link}/`)).toBe('receipt-dir-invalid');
    expect(await reasonOf(`${real}/`)).toBe('receipt-dir-invalid');
    // A real directory under a symlinked parent is refused too.
    mkdirSync(join(real, 'child'));
    writeFileSync(join(real, 'child', 'receipt-7'), `Head: ${HEAD}\n`);
    expect(await reasonOf(join(link, 'child'))).toBe('receipt-dir-invalid');
  });

  it('refuses a symlinked, directory, oversize, empty, NUL, invalid-utf8 or many-Head receipt', async () => {
    const dir = tempDir();
    const target = join(dir, 'target');
    writeFileSync(target, `Head: ${HEAD}\n`);
    symlinkSync(target, join(dir, 'receipt-7'));
    expect(await reasonOf(dir)).toBe('receipt-not-regular');
    rmSync(join(dir, 'receipt-7'));
    mkdirSync(join(dir, 'receipt-7'));
    expect(await reasonOf(dir)).toBe('receipt-not-regular');
    rmSync(join(dir, 'receipt-7'), { recursive: true });
    const cases: Array<[string | Buffer, string]> = [
      [Buffer.alloc(LAND_RECEIPT_MAX_BYTES + 1, 0x61), 'receipt-too-large'],
      ['', 'receipt-unreadable'],
      [Buffer.from(`Head: ${HEAD}\n\0`), 'receipt-unreadable'],
      [Buffer.from([0xff, 0xfe, 0x0a]), 'receipt-unreadable'],
      [Array.from({ length: 9 }, () => `Head: ${HEAD}`).join('\n'), 'receipt-unreadable'],
    ];
    for (const [body, reason] of cases) {
      writeFileSync(join(dir, 'receipt-7'), body);
      expect(await reasonOf(dir)).toBe(reason);
    }
  });

  it('does not hang on a FIFO named like the receipt', async () => {
    const dir = tempDir();
    execFileSync('mkfifo', [join(dir, 'receipt-7')]);
    expect(await reasonOf(dir)).toBe('receipt-not-regular');
  });

  it('the receipt read reports receipt-io-error when the open or the read fails for another reason', async () => {
    const dir = tempDir();
    // The open fails with a code that is neither ENOENT, ELOOP nor EMLINK.
    armedOpenFailure.kind = 'open-error';
    expect(await readReceiptFile(dir, 7)).toEqual({ ok: false, reason: 'receipt-io-error' });
    // A stat that throws after the open is the same refusal.
    writeFileSync(join(dir, 'receipt-7'), `Head: ${HEAD}\n`);
    armedOpenFailure.kind = 'stat-throws';
    expect(await readReceiptFile(dir, 7)).toEqual({ ok: false, reason: 'receipt-io-error' });
  });

  it.skipIf(!canRefuseByMode)('the receipt read reports receipt-io-error for a file the process may not open', async () => {
    const dir = tempDir();
    const file = join(dir, 'receipt-7');
    writeFileSync(file, `Head: ${HEAD}\n`);
    chmodSync(file, 0o000);
    expect(await readReceiptFile(dir, 7)).toEqual({ ok: false, reason: 'receipt-io-error' });
  });

  it('answers unavailable when the installation does not name exactly one repository', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'receipt-7'), `Head: ${HEAD}\n`);
    const answer = await createLandReceiptHeadPort({ dir, singleRepository: false }).read({ key: KEY, headOid: HEAD });
    expect(answer).toEqual({ outcome: 'unavailable', reason: 'receipt-repository-scope' });
  });

  it('reads distinct Head oids for the carry binding and rejects a bad pr number', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'receipt-7'), `Head: ${HEAD}\nHead: ${OTHER}\n`);
    expect(await readReceiptFile(dir, 7)).toMatchObject({ ok: true, present: true, heads: [HEAD, OTHER] });
    expect(await readReceiptFile(dir, 0)).toEqual({ ok: false, reason: 'receipt-unreadable' });
  });
});

describe('receipt through the real use case', () => {
  const metaFor = (tier: 1 | 2) => ({ labels: [`tier:${tier}`], isDraft: false, headBranch: 'helper/x', baseBranch: 'main', isForkPullRequest: false });
  const build = (dir: string, known: ReadonlySet<string> | undefined, tier: 1 | 2, put = vi.fn(async (request: { record: never }) => ({ outcome: 'saved' as const, record: request.record }))) =>
    ({
      put,
      useCase: new AdoptLandingUseCase({
        meta: { read: async () => ({ outcome: 'found', meta: metaFor(tier) }) },
        receipt: createLandReceiptHeadPort({ dir, singleRepository: true, knownFamilies: known }),
        carry: { read: async () => ({ outcome: 'found', reviewedHeadOid: HEAD, carry: 'reviewed-head', reviewedPaths: ['src/a.ts'] }) },
        halt: { read: async () => ({ state: 'clear', record: null }) } as never,
        killallTrainPause: { read: async () => ({ status: 'clear' }) } as never,
        repository: { read: async () => ({ status: 'missing' }), put } as never,
        readRestrictedPaths: async () => ['restricted-root'],
        isProxy: () => false,
      }),
    });
  const request = (tier: 1 | 2) => ({
    ...KEY, mode: 'dry-run' as const, tier, ownerOk: [], adopter: 'orch',
    nowIso: '2026-12-12T11:00:00.000Z', deadlineIso: '2026-12-12T11:01:00.000Z',
  });

  it('reads a 64-hex digest and passes Tier 1; Tier 2 refuses an absent family', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'receipt-7'), `Head: ${HEAD}\n`);
    const { useCase } = build(dir, new Set(['claude']), 1);
    const portAnswer = await createLandReceiptHeadPort({ dir, singleRepository: true }).read({ key: KEY, headOid: HEAD });
    expect(portAnswer).toMatchObject({ outcome: 'found', headLinePresent: true, receiptModelFamily: null });
    expect((portAnswer as { receiptDigest: string }).receiptDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(await useCase.adopt(request(1))).toMatchObject({ outcome: 'verdict', verdict: { ok: true } });
    const tier2 = build(dir, new Set(['claude']), 2).useCase;
    expect(await tier2.adopt(request(2))).toMatchObject({ outcome: 'verdict', verdict: { ok: false } });
    expect(JSON.stringify(await tier2.adopt(request(2)))).toContain('receipt-head-missing');
  });

  it('accepts a known Family line end to end at Tier 2', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'receipt-7'), `Head: ${HEAD}\nFamily: claude\n`);
    const { useCase } = build(dir, new Set(['claude']), 2);
    expect(await useCase.adopt(request(2))).toMatchObject({ outcome: 'verdict', verdict: { ok: true } });
  });

  it('refuses an unknown, duplicated or malformed Family line at Tier 2', async () => {
    for (const lines of ['Family: mystery\n', 'Family: claude\nFamily: claude\n', 'Family: Claude\n', 'Family:\n', 'Family: claude x\n', 'Family: claude\n Family: malformed\n', 'Family: claude\n\tFamily: claude\n', 'Family: claude\r\n', 'Family:\tclaude\n']) {
      const dir = tempDir();
      writeFileSync(join(dir, 'receipt-7'), `Head: ${HEAD}\n${lines}`);
      const answer = await createLandReceiptHeadPort({ dir, singleRepository: true, knownFamilies: new Set(['claude']) }).read({ key: KEY, headOid: HEAD });
      expect(answer).toMatchObject({ outcome: 'found', receiptModelFamily: null });
      const { useCase } = build(dir, new Set(['claude']), 2);
      expect(await useCase.adopt(request(2))).toMatchObject({ outcome: 'verdict', verdict: { ok: false } });
    }
  });
});

describe('receipt family set and limits', () => {
  const read = (dir: string, known: ReadonlySet<string> | undefined) =>
    createLandReceiptHeadPort({ dir, singleRepository: true, knownFamilies: known }).read({ key: KEY, headOid: HEAD });

  it('leaves a well-formed Family line unset for an empty or undefined known set', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'receipt-7'), `Head: ${HEAD}\nFamily: claude\n`);
    expect(await read(dir, new Set())).toMatchObject({ receiptModelFamily: null });
    expect(await read(dir, undefined)).toMatchObject({ receiptModelFamily: null });
    expect(await read(dir, new Set(['claude']))).toMatchObject({ receiptModelFamily: 'claude' });
  });

  it('refuses nine or more Family lines as unreadable', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'receipt-7'), `Head: ${HEAD}\n${'Family: claude\n'.repeat(9)}`);
    expect(await read(dir, new Set(['claude']))).toEqual({ outcome: 'unavailable', reason: 'receipt-unreadable' });
  });
});

