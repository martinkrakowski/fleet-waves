// Runner client credential class: lasting tokens for the process that submits runner jobs. The
// owner-placed file has the format and the rules of the runner digest file, with the token's scope in
// the second field: `<token name> <operate|read> <sha256 hex>`, two lines per name for rotation. It is
// re-read on every authentication, so removing a line revokes that token at once.
import type { H3Event } from "h3";

import { getRunnerCredentialPort, RUNNER_TOKEN_PATTERN } from "./runner-credentials.js";
import { matchDigestRecord, readRunnerDigestFile, type RunnerDigestRecord } from "./runner-digest-file.js";

const CLIENT_SCOPES = ["operate", "read"] as const;
export type RunnerClientScope = (typeof CLIENT_SCOPES)[number];

export interface RunnerClientToken {
  /** The name in the file behind a fixed prefix, so that no name can spell another token's id. */
  readonly tokenId: string;
  readonly scopes: readonly [RunnerClientScope];
}

const TOKEN_ID_PREFIX = "runner-client:";

let clientFile: string | null = null;

export function configureRunnerClientFile(filePath: string | null): void {
  clientFile = filePath;
}

function scopeOf(value: string): RunnerClientScope | null {
  return CLIENT_SCOPES.find((scope) => scope === value) ?? null;
}

/** The file's records, or null unless it is readable and every name in it has exactly one known scope. */
export function readRunnerClientFile(filePath: string): readonly RunnerDigestRecord[] | null {
  const file = readRunnerDigestFile(filePath);
  if (!file.ok) {
    return null;
  }
  const scopes = new Map(file.records.map(({ runnerId: name, hostScope: scope }) => [name, scope]));
  return file.records.every(({ runnerId: name, hostScope: scope }) => scopeOf(scope) !== null && scopes.get(name) === scope)
    ? file.records
    : null;
}

/** False unless the runner credential class definitely does not know the token: the two classes stay disjoint. */
function isNoRunnerCredential(token: string): boolean {
  const result = getRunnerCredentialPort()?.authenticate(token);
  return result === undefined || (!result.ok && result.reason === "unknown");
}

/** The runner client a bearer token belongs to; null for an unknown token and for any fault of the file. */
export function authenticateRunnerClient(token: string): RunnerClientToken | null {
  if (clientFile === null || !RUNNER_TOKEN_PATTERN.test(token)) {
    return null;
  }
  const record = matchDigestRecord(readRunnerClientFile(clientFile) ?? [], token);
  const scope = record === null ? null : scopeOf(record.hostScope);
  if (record === null || scope === null || !isNoRunnerCredential(token)) {
    return null;
  }
  return { tokenId: `${TOKEN_ID_PREFIX}${record.runnerId}`, scopes: [scope] };
}

/** Set by the security middleware only, after it authenticated the request's bearer token. */
export function setRequestRunnerClient(event: H3Event, client: RunnerClientToken): void {
  event.context.runnerClient = client;
}

export function requestRunnerClient(event: H3Event): RunnerClientToken | null {
  return (event.context as { runnerClient?: RunnerClientToken } | undefined)?.runnerClient ?? null;
}
