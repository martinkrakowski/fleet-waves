import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { JsonObject } from '@fleet/hostd-protocol';
import { createAuditLog, createFileAuditSink } from './audit-log.js';
import { loadConfig } from './config.js';
import { createGateListHandler, createGatePollHandler } from './handlers/gate-read.js';
import { createGateStartHandler } from './handlers/gate-start.js';
import { createHostProbeHandler } from './handlers/host-probe.js';
import { createWorktreeInspectHandler } from './handlers/worktree-inspect.js';
import { runSession, type VerbHandler, type VerbHandlerOutcome } from './session.js';
import { createStdioTransport } from './stdio-transport.js';

const AGENT_VERSION = '0.1.0';
const USAGE = 'usage: fleet-hostd --version | fleet-hostd --stdio --config <path> --state-dir <path>\n';

type ParsedArgs =
  | { readonly mode: 'version' }
  | { readonly mode: 'stdio'; readonly configPath: string; readonly stateDir: string };

function readValue(argv: readonly string[], index: number): string | undefined {
  const value = argv[index];
  if (value === undefined || value.length === 0 || value.startsWith('--')) return undefined;
  return value;
}

export function parseArgs(argv: readonly string[]): ParsedArgs | undefined {
  if (argv.length === 1 && argv[0] === '--version') return { mode: 'version' };
  let stdio = false;
  let configPath: string | undefined;
  let stateDir: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--stdio') {
      if (stdio) return undefined;
      stdio = true;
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
    } else {
      return undefined;
    }
  }
  if (!stdio || configPath === undefined || stateDir === undefined) return undefined;
  return { mode: 'stdio', configPath, stateDir };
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
  const stateDir = path.resolve(args.stateDir);
  const config = await loadConfig(args.configPath, stateDir);
  const auditLogPath = config.ok ? config.config.auditLogPath : path.join(stateDir, 'audit.jsonl');
  await mkdir(path.dirname(auditLogPath), { recursive: true, mode: 0o700 });
  const handlers = new Map<string, VerbHandler>([
    // `host.probe` predates the typed handler outcome and reports unconditioned
    // success; it is lifted into one here rather than changing its file.
    ['host.probe', liftHostProbe(createHostProbeHandler({ agentVersion: AGENT_VERSION, config }))],
    ['worktree.inspect', createWorktreeInspectHandler({ config })],
    ['gate.poll', createGatePollHandler({ config })],
    ['gate.list', createGateListHandler({ config })],
    ['gate.start', createGateStartHandler({ config })],
  ]);
  return runSession({
    transport: createStdioTransport({ input: process.stdin, output: process.stdout }),
    config,
    handlers,
    audit: createAuditLog(createFileAuditSink(auditLogPath)),
    agentVersion: AGENT_VERSION,
  });
}

function liftHostProbe(handler: { handle(args: unknown): JsonObject }): VerbHandler {
  return {
    handle: async (args: unknown): Promise<VerbHandlerOutcome> => ({ ok: true, result: handler.handle(args) }),
  };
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
