// @generated adapter stub — signature-matched for step 4 (no behaviour).
/**
 * EvidenceArchiveAdapter implements EvidenceArchivePort.
 * With `archiveDir` each text is written atomically, readable by its owner only,
 * and is returned only while its bytes match the digest in the reference.
 * Without it the text is kept in memory for the life of the adapter.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ArchiveEvidenceRequest,
  ArchiveEvidenceResult,
  EvidenceArchivePort,
} from '../../application/ports/out/EvidenceArchivePort.out-port.js';
import { writeBytesAtomically } from './file-store.js';

export interface EvidenceArchiveOptions {
  /** When set, archived artifacts are written as `<sha256>.txt`. */
  readonly archiveDir?: string;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function digestFromEvidenceRef(evidenceRef: string): string | null {
  const separatorIndex = evidenceRef.lastIndexOf('@');
  if (separatorIndex === -1) {
    return null;
  }
  const digest = evidenceRef.slice(separatorIndex + 1);
  return /^[0-9a-f]{64}$/.test(digest) ? digest : null;
}

export class EvidenceArchiveAdapter implements EvidenceArchivePort {
  private readonly artifacts = new Map<string, string>();

  constructor(private readonly options: EvidenceArchiveOptions = {}) {}

  async archiveEvidence(request: ArchiveEvidenceRequest): Promise<ArchiveEvidenceResult> {
    const bytes = Buffer.from(request.content, 'utf8');
    const digest = sha256Hex(bytes);
    // The reference carries the digest, so identical content is stored once
    // and a reference can be re-verified against its bytes later.
    const evidenceRef = `evidence://${request.artifactId}@${digest}`;
    const path = this.pathFor(digest);
    if (path === null) {
      this.artifacts.set(digest, request.content);
    } else if (this.read(path, digest) === null) {
      await writeBytesAtomically(path, bytes);
    }
    return { evidenceRef, digest };
  }

  async readArchivedEvidence(evidenceRef: string): Promise<string | null> {
    const digest = digestFromEvidenceRef(evidenceRef);
    if (digest === null) {
      return null;
    }
    const path = this.pathFor(digest);
    if (path === null) {
      return this.artifacts.get(digest) ?? null;
    }
    return this.read(path, digest);
  }

  private pathFor(digest: string): string | null {
    const archiveDir = this.options.archiveDir;
    return archiveDir === undefined ? null : join(archiveDir, `${digest}.txt`);
  }

  /** The text of the file, or null when it is unreadable or does not match the digest. */
  private read(path: string, digest: string): string | null {
    try {
      const bytes = readFileSync(path);
      return sha256Hex(bytes) === digest ? bytes.toString('utf8') : null;
    } catch {
      return null;
    }
  }
}
