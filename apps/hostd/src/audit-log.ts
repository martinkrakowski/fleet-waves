import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import type { JsonObject, JsonValue } from '@fleet/hostd-protocol';

/** UTF-16 code-unit order: the order the default `sort()` gives strings, stated explicitly. */
function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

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

const MAX_CANONICAL_DEPTH = 64;
const DEPTH_LIMIT_MARKER = '"[depth-limit]"';

function canonicalJson(value: JsonValue, depth: number = 0): string {
  if (depth > MAX_CANONICAL_DEPTH) return DEPTH_LIMIT_MARKER;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items = value.map((item: JsonValue) => canonicalJson(item, depth + 1));
    return `[${items.join(',')}]`;
  }
  const record = value as JsonObject;
  const members = Object.keys(record)
    .sort(compareCodeUnits)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key] as JsonValue, depth + 1)}`);
  return `{${members.join(',')}}`;
}

/**
 * The sha256 of the canonical arguments with the per-job `key` removed. The key
 * is never digested or written: it is a secret that must not reach the log.
 */
export function argsDigest(args: JsonObject): string {
  const withoutKey = Object.fromEntries(Object.entries(args).filter(([name]) => name !== 'key'));
  return createHash('sha256').update(canonicalJson(withoutKey), 'utf8').digest('hex');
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
