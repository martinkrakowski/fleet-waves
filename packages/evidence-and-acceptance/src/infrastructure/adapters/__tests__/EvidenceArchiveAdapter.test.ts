import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  promises,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EvidenceArchiveAdapter } from '../EvidenceArchiveAdapter.adapter.js';

const CONTENT = 'ci: pass — ünïcode\n';
const DIGEST = createHash('sha256').update(CONTENT, 'utf8').digest('hex');
const REF = `evidence://artifact-1@${DIGEST}`;
const REQUEST = { artifactId: 'artifact-1', candidateHeadSha: 'a'.repeat(40), content: CONTENT };

describe('EvidenceArchiveAdapter with an archive directory', () => {
  let archiveDir: string;
  let path: string;

  beforeEach(() => {
    archiveDir = mkdtempSync(join(tmpdir(), 'evidence-archive-'));
    path = join(archiveDir, `${DIGEST}.txt`);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(archiveDir, { recursive: true, force: true });
  });

  it('reads archived text whose bytes changed as absent', async () => {
    const adapter = new EvidenceArchiveAdapter({ archiveDir });
    await adapter.archiveEvidence(REQUEST);
    expect(await adapter.readArchivedEvidence(REF)).toBe(CONTENT);

    writeFileSync(path, `${CONTENT}changed`);

    expect(await adapter.readArchivedEvidence(REF)).toBeNull();
    expect(await new EvidenceArchiveAdapter({ archiveDir }).readArchivedEvidence(REF)).toBeNull();
  });

  it('reads a missing archive file as absent', async () => {
    const adapter = new EvidenceArchiveAdapter({ archiveDir });

    expect(await adapter.readArchivedEvidence(REF)).toBeNull();
    mkdirSync(path);
    expect(await adapter.readArchivedEvidence(REF)).toBeNull();
  });

  it('leaves no partial file when the archive write fails', async () => {
    const rename = vi.spyOn(promises, 'rename').mockRejectedValue(new Error('rename failed'));
    const adapter = new EvidenceArchiveAdapter({ archiveDir });

    await expect(adapter.archiveEvidence(REQUEST)).rejects.toThrow('rename failed');

    expect(rename).toHaveBeenCalledOnce();
    expect(readdirSync(archiveDir)).toEqual([]);
  });

  it('writes an archive file readable by its owner only', async () => {
    await new EvidenceArchiveAdapter({ archiveDir }).archiveEvidence(REQUEST);

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toBe(CONTENT);
  });

  it('does not rewrite an archive file that already holds the text', async () => {
    const adapter = new EvidenceArchiveAdapter({ archiveDir });
    await adapter.archiveEvidence(REQUEST);
    const past = new Date('2020-01-01T00:00:00Z');
    utimesSync(path, past, past);
    const before = statSync(path);

    const result = await adapter.archiveEvidence(REQUEST);

    expect(result).toEqual({ evidenceRef: REF, digest: DIGEST });
    expect(statSync(path).ino).toBe(before.ino);
    expect(statSync(path).mtimeMs).toBe(past.getTime());
  });

  it('replaces an archive file that holds other bytes', async () => {
    writeFileSync(path, 'other bytes');

    await new EvidenceArchiveAdapter({ archiveDir }).archiveEvidence(REQUEST);

    expect(readFileSync(path, 'utf8')).toBe(CONTENT);
  });

  it('keeps archived text in memory only when no directory is set', async () => {
    const inMemory = new EvidenceArchiveAdapter();
    await inMemory.archiveEvidence(REQUEST);
    expect(await inMemory.readArchivedEvidence(REF)).toBe(CONTENT);
    expect(await new EvidenceArchiveAdapter().readArchivedEvidence(REF)).toBeNull();

    const onDisk = new EvidenceArchiveAdapter({ archiveDir });
    await onDisk.archiveEvidence(REQUEST);
    rmSync(path);

    expect(await onDisk.readArchivedEvidence(REF)).toBeNull();
  });
});
