import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import type { JsonObject, JsonValue } from '@fleet/hostd-protocol';

export interface AuditEntry {
  readonly id: string;
  readonly verb: string;
  readonly epoch: number;
  readonly argsDigest: string;
  readonly outcome: string;
}

export interface AuditSink {
  append(line: string): Promise<void>;
}

export type AuditWriteResult = { readonly ok: true } | { readonly ok: false; readonly reason: 'write-failed' };

export interface AuditLog {
  record(entry: AuditEntry): Promise<AuditWriteResult>;
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item: JsonValue) => canonicalJson(item)).join(',')}]`;
  const record = value as JsonObject;
  const members = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key] as JsonValue)}`);
  return `{${members.join(',')}}`;
}

export function argsDigest(args: JsonObject): string {
  return createHash('sha256').update(canonicalJson(args), 'utf8').digest('hex');
}

export function createAuditLog(sink: AuditSink): AuditLog {
  return {
    async record(entry) {
      const line = JSON.stringify({
        id: entry.id,
        verb: entry.verb,
        epoch: entry.epoch,
        argsDigest: entry.argsDigest,
        outcome: entry.outcome,
      });
      try {
        await sink.append(`${line}\n`);
        return { ok: true };
      } catch {
        return { ok: false, reason: 'write-failed' };
      }
    },
  };
}

export function createFileAuditSink(filePath: string): AuditSink {
  return {
    append: (line) => appendFile(filePath, line, { encoding: 'utf8', flag: 'a', mode: 0o600 }),
  };
}
