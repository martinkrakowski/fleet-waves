/**
 * `fleet-v2 hostd render-config --host <name>`: print the host agent's
 * configuration for one named host, derived from the installation. Read-only:
 * it opens no connection, starts no subprocess and writes no file.
 */

import { isAbsolute } from 'node:path';
import { types } from 'node:util';

import { loadInstallation, type LoadResult } from '@fleet/installation';

import type { CliIo } from './index.js';

/** UTF-16 code-unit order: the order the default `sort()` gives strings, stated explicitly. */
function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export const HOSTD_HELP = `Usage: fleet-v2 hostd render-config --host <name>
  hostd render-config --host <name>   print the host agent's configuration (JSON: worktreeRoots, repositories) for one installed host; read-only
Exit codes: 0 printed, 1 refused (no usable installation or host), 2 usage error.`;

export interface HostdCliOptions {
  /** Replaces the installation loader (tests only). */
  readonly loadResult?: LoadResult;
}

const HELP_TOKENS: readonly string[] = ['help', '--help', '-h'];

/** True when argv asks for help; never throws. */
export function hostdHelpRequested(argv: readonly string[]): boolean {
  try {
    if (!Array.isArray(argv) || argv.length === 0) return false;
    const first: unknown = argv[0];
    if (typeof first !== 'string') return false;
    if (HELP_TOKENS.includes(first)) return true;
    return first === 'render-config' && argv.length === 2 && (argv[1] === '--help' || argv[1] === '-h');
  } catch {
    return false;
  }
}

function usage(io: CliIo): number {
  io.stderr(`Invalid hostd arguments\n${HOSTD_HELP}\n`);
  return 2;
}

function refuse(io: CliIo, message: string): number {
  io.stderr(`${message}\n`);
  return 1;
}

function parseHostFlag(rest: readonly string[]): string | undefined {
  if (rest.length === 2 && rest[0] === '--host') {
    return rest[1] === '' ? undefined : rest[1];
  }
  if (rest.length === 1 && rest[0] !== undefined && rest[0].startsWith('--host=')) {
    const value = rest[0].slice('--host='.length);
    return value === '' ? undefined : value;
  }
  return undefined;
}

/** A plain, non-Proxy object; its data properties are read one at a time without running a getter. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !types.isProxy(value);
}

function ownData(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !('value' in descriptor)) return undefined;
    return descriptor.value;
  } catch {
    return undefined;
  }
}

/** The sorted repository names of `policy.merge.repos`, or `[]` when absent or unreadable. */
function readRepositories(installation: unknown): string[] {
  try {
    const policy = ownData(installation as object, 'policy');
    if (!isPlainObject(policy)) return [];
    const merge = ownData(policy, 'merge');
    if (!isPlainObject(merge)) return [];
    const repos = ownData(merge, 'repos');
    if (!isPlainObject(repos)) return [];
    return Object.keys(repos).sort(compareCodeUnits);
  } catch {
    return [];
  }
}

export async function hostdCommand(
  argv: readonly string[],
  io: CliIo,
  options: HostdCliOptions = {},
): Promise<number> {
  if (hostdHelpRequested(argv)) {
    io.stdout(`${HOSTD_HELP}\n`);
    return 0;
  }
  if (argv.length === 0 || argv[0] !== 'render-config') {
    return usage(io);
  }
  const hostName = parseHostFlag(argv.slice(1));
  if (hostName === undefined) {
    return usage(io);
  }
  const loadResult = options.loadResult ?? loadInstallation();
  if (loadResult.status === 'absent') {
    return refuse(io, 'installation missing: there is no host to render a configuration for');
  }
  if (loadResult.status === 'invalid') {
    return refuse(io, 'installation invalid: hostd render-config refuses to read it');
  }
  const installation: unknown = loadResult.installation;
  if (!isPlainObject(installation) || ownData(installation, 'schemaVersion') !== 2) {
    return refuse(io, 'hostd render-config needs a schema version 2 installation with named hosts');
  }
  const hosts = ownData(installation, 'hosts');
  if (!isPlainObject(hosts)) {
    return refuse(io, 'hostd render-config needs a schema version 2 installation with named hosts');
  }
  const host = ownData(hosts, hostName);
  if (!isPlainObject(host)) {
    return refuse(io, `no host named '${hostName}' is configured in the installation`);
  }
  const worktreeRoot = ownData(host, 'worktreeRoot');
  if (
    typeof worktreeRoot !== 'string' ||
    worktreeRoot.length === 0 ||
    worktreeRoot.includes('\0') ||
    !isAbsolute(worktreeRoot)
  ) {
    return refuse(io, `host '${hostName}' has no usable absolute worktree root`);
  }
  const rendered = { worktreeRoots: [worktreeRoot], repositories: readRepositories(installation) };
  io.stdout(`${JSON.stringify(rendered, null, 2)}\n`);
  return 0;
}
