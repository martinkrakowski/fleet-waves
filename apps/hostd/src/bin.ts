import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAuditLog, createFileAuditSink } from './audit-log.js';
import { loadConfig } from './config.js';
import { AGENT_VERSION, buildHandlers } from './handler-map.js';
import { DEFAULT_MAX_JOBS, MAX_MAX_JOBS, runPullAgent } from './pull-main.js';
import { runSession } from './session.js';
import { createStdioTransport } from './stdio-transport.js';

const USAGE =
  'usage: fleet-hostd --version | fleet-hostd --stdio --config <path> --state-dir <path>' +
  ' | fleet-hostd --pull --config <path> --state-dir <path> --server <url> --credential-file <path> [--max-jobs <n>]\n';

type ParsedArgs =
  | { readonly mode: 'version' }
  | { readonly mode: 'stdio'; readonly configPath: string; readonly stateDir: string }
  | {
      readonly mode: 'pull';
      readonly configPath: string;
      readonly stateDir: string;
      readonly server: string;
      readonly credentialFile: string;
      readonly maxJobs: number;
    };

/** A decimal job count in 1..`MAX_MAX_JOBS`; no sign, fraction, exponent or leading zero. */
function parseMaxJobs(value: string): number | undefined {
  if (!/^[1-9][0-9]{0,6}$/.test(value)) return undefined;
  const count = Number(value);
  return count <= MAX_MAX_JOBS ? count : undefined;
}

function readValue(argv: readonly string[], index: number): string | undefined {
  const value = argv[index];
  if (value === undefined || value.length === 0 || value.startsWith('--')) return undefined;
  return value;
}

export function parseArgs(argv: readonly string[]): ParsedArgs | undefined {
  if (argv.length === 1 && argv[0] === '--version') return { mode: 'version' };
  let stdio = false;
  let pull = false;
  let configPath: string | undefined;
  let stateDir: string | undefined;
  let server: string | undefined;
  let credentialFile: string | undefined;
  let maxJobs: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--stdio') {
      if (stdio) return undefined;
      stdio = true;
    } else if (token === '--pull') {
      if (pull) return undefined;
      pull = true;
    } else if (token === '--config') {
      const value = readValue(argv, index + 1);
      if (configPath !== undefined || value === undefined) return undefined;
      configPath = value;
      index += 1;
    } else if (token === '--state-dir') {
      const value = readValue(argv, index + 1);
      if (stateDir !== undefined || value === undefined) return undefined;
      stateDir = value;
      index += 1;
    } else if (token === '--server') {
      const value = readValue(argv, index + 1);
      if (server !== undefined || value === undefined) return undefined;
      server = value;
      index += 1;
    } else if (token === '--credential-file') {
      const value = readValue(argv, index + 1);
      if (credentialFile !== undefined || value === undefined) return undefined;
      credentialFile = value;
      index += 1;
    } else if (token === '--max-jobs') {
      const value = readValue(argv, index + 1);
      const parsed = value === undefined ? undefined : parseMaxJobs(value);
      if (maxJobs !== undefined || parsed === undefined) return undefined;
      maxJobs = parsed;
      index += 1;
    } else {
      return undefined;
    }
  }
  if (stdio === pull || configPath === undefined || stateDir === undefined) return undefined;
  if (stdio) {
    if (server !== undefined || credentialFile !== undefined || maxJobs !== undefined) return undefined;
    return { mode: 'stdio', configPath, stateDir };
  }
  if (server === undefined || credentialFile === undefined) return undefined;
  return { mode: 'pull', configPath, stateDir, server, credentialFile, maxJobs: maxJobs ?? DEFAULT_MAX_JOBS };
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  if (args.mode === 'version') {
    process.stdout.write(`${AGENT_VERSION}\n`);
    return 0;
  }
  if (args.mode === 'pull') {
    return runPullAgent({
      configPath: args.configPath,
      stateDir: args.stateDir,
      server: args.server,
      credentialFile: args.credentialFile,
      maxJobs: args.maxJobs,
    });
  }
  const stateDir = path.resolve(args.stateDir);
  const config = await loadConfig(args.configPath, stateDir);
  const auditLogPath = config.ok ? config.config.auditLogPath : path.join(stateDir, 'audit.jsonl');
  await mkdir(path.dirname(auditLogPath), { recursive: true, mode: 0o700 });
  const handlers = buildHandlers(config);
  return runSession({
    transport: createStdioTransport({ input: process.stdin, output: process.stdout }),
    config,
    handlers,
    audit: createAuditLog(createFileAuditSink(auditLogPath)),
    agentVersion: AGENT_VERSION,
  });
}

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write('fleet-hostd: failed to start\n');
      process.exitCode = 1;
    },
  );
}
