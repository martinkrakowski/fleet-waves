/**
 * `fleet-v2 conductor release-start` records a unit as a waiting start (or drops one) and
 * `conductor waiting-starts` lists them. Neither starts anything. Each prints one JSON document that carries ids,
 * codes, digests and times only: exit 0 done, 1 refused, 2 usage error or no state directory.
 */

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { types } from 'node:util';

import {
  ReleaseWaitingStartUseCase,
  WaitingStartStoreAdapter,
  WORK_ORDER_ID,
  type ReadBriefFileResult,
  type ReleaseWaitingStartInput,
  type WaitingStartStorePort,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;
const HOLD_CODE = /^[A-Za-z0-9._-]{1,64}$/;
const SINGLE_FLAGS = new Set(['--request', '--tier', '--notes', '--repository-path', '--hold', '--drop']);

type FileRead =
  | { readonly outcome: 'ok'; readonly text: string }
  | { readonly outcome: 'link' | 'missing' | 'unusable' };

/** A regular file of at most `maxBytes` of UTF-8, never through a symbolic link. */
async function readBoundedFile(path: string, maxBytes: number): Promise<FileRead> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') return { outcome: 'link' };
    return { outcome: code === 'ENOENT' ? 'missing' : 'unusable' };
  }
  try {
    if (!(await handle.stat()).isFile()) return { outcome: 'unusable' };
    // One byte past the limit shows an over-long file, also one that grows while it is read.
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    let read = 1;
    while (read > 0 && length < buffer.length) {
      ({ bytesRead: read } = await handle.read(buffer, length, buffer.length - length, length));
      length += read;
    }
    if (length > maxBytes) return { outcome: 'unusable' };
    return { outcome: 'ok', text: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)) };
  } catch {
    return { outcome: 'unusable' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Whether any component of an absolute path is a symbolic link. The path is walked as written, so a `..` after a link
 * does not hide it. A component that cannot be inspected is left to the read, which refuses it.
 */
async function crossesLink(path: string): Promise<boolean> {
  let prefix = '';
  for (const part of path.split('/').filter((segment) => segment !== '')) {
    prefix = `${prefix}/${part}`;
    try {
      if ((await lstat(prefix)).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function readBriefFile(path: string): Promise<ReadBriefFileResult> {
  if (await crossesLink(path)) return { outcome: 'refused', reason: 'file-is-link' };
  const read = await readBoundedFile(path, MAX_TEXT_BYTES);
  if (read.outcome === 'ok') return read;
  if (read.outcome === 'link') return { outcome: 'refused', reason: 'file-is-link' };
  return { outcome: 'refused', reason: read.outcome === 'missing' ? 'brief-missing' : 'invalid-request' };
}

interface ReleaseFlags {
  readonly request: string;
  readonly notes: string;
  readonly tier: 1 | 2;
  readonly repositoryPath: string;
  readonly batchIds: readonly string[];
  readonly holdCode: string | null;
}

type Parsed =
  | { readonly kind: 'release'; readonly flags: ReleaseFlags }
  | { readonly kind: 'drop'; readonly workOrderId: string }
  | { readonly kind: 'usage' };

const USAGE: Parsed = { kind: 'usage' };

/** Every flag takes a value; only `--batch-id` repeats. */
function readValues(argv: readonly string[]): { values: Map<string, string>; batchIds: string[] } | null {
  const values = new Map<string, string>();
  const batchIds: string[] = [];
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] as string;
    const value = argv[index + 1];
    if (value === undefined || value === '' || value.startsWith('--')) return null;
    if (flag === '--batch-id' && WORK_ORDER_ID.test(value)) batchIds.push(value);
    else if (SINGLE_FLAGS.has(flag) && !values.has(flag)) values.set(flag, value);
    else return null;
  }
  return { values, batchIds };
}

function parseArgs(argv: readonly string[]): Parsed {
  const read = readValues(argv);
  if (read === null) return USAGE;
  const { values, batchIds } = read;
  const drop = values.get('--drop');
  if (drop !== undefined) {
    return values.size === 1 && batchIds.length === 0 && WORK_ORDER_ID.test(drop) ? { kind: 'drop', workOrderId: drop } : USAGE;
  }
  const request = values.get('--request');
  const notes = values.get('--notes');
  const tier = values.get('--tier');
  const repositoryPath = values.get('--repository-path');
  const holdCode = values.get('--hold') ?? null;
  if (request === undefined || notes === undefined || (tier !== '1' && tier !== '2')) return USAGE;
  if (repositoryPath === undefined || !isAbsolute(repositoryPath)) return USAGE;
  if (holdCode !== null && !HOLD_CODE.test(holdCode)) return USAGE;
  return { kind: 'release', flags: { request, notes, tier: tier === '1' ? 1 : 2, repositoryPath, batchIds, holdCode } };
}

function print(io: CliIo, document: Readonly<Record<string, unknown>>, code: number): number {
  io.stdout(`${JSON.stringify(document)}\n`);
  return code;
}

const refuse = (io: CliIo, reason: string): number => print(io, { outcome: 'refused', reason }, 1);

function usage(io: CliIo, message: string): number {
  io.stderr(`${message}\n${CONDUCTOR_HELP}\n`);
  return 2;
}

const nowOf = (options: ConductorCliOptions): string =>
  options.now !== undefined ? options.now() : new Date().toISOString();

async function readInput(flags: ReleaseFlags): Promise<ReleaseWaitingStartInput | 'file-is-link' | 'invalid-request'> {
  const request = await readBoundedFile(flags.request, MAX_REQUEST_BYTES);
  const notes = await readBoundedFile(flags.notes, MAX_TEXT_BYTES);
  if (request.outcome === 'link' || notes.outcome === 'link') return 'file-is-link';
  if (request.outcome !== 'ok' || notes.outcome !== 'ok') return 'invalid-request';
  let parsed: unknown;
  try {
    parsed = JSON.parse(request.text);
  } catch {
    return 'invalid-request';
  }
  const { tier, repositoryPath, batchIds, holdCode } = flags;
  return { request: parsed, notes: notes.text, tier, repositoryPath, batchIds, holdCode };
}

async function release(
  flags: ReleaseFlags,
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
  store: WaitingStartStorePort,
): Promise<number> {
  const input = await readInput(flags);
  if (typeof input === 'string') return refuse(io, input);
  const useCase = new ReleaseWaitingStartUseCase({
    store,
    isProxy: types.isProxy,
    findWorkOrder: (id) => runtime.execution.workOrderRepository.findWorkOrderById(id),
    admit: (request) => runtime.execution.admitBrief.execute(request),
    readBriefFile,
    newUlid: () => runtime.conductor.newUlid(),
    nowIso: () => nowOf(options),
    sha256: (text) => createHash('sha256').update(text, 'utf8').digest('hex'),
  });
  const result = await useCase.execute(input);
  if (result.outcome === 'refused') return refuse(io, result.reason);
  const { workOrderId, tier, runId, attemptId, holdCode, releasedAtIso, payloadSha256 } = result.record;
  return print(
    io,
    { outcome: result.outcome, workOrderId, tier, runId, attemptId, holdCode, releasedAtIso, payloadSha256 },
    0,
  );
}

async function drop(
  workOrderId: string,
  io: CliIo,
  options: ConductorCliOptions,
  store: WaitingStartStorePort,
): Promise<number> {
  const listed = await store.list();
  if (listed.outcome !== 'ok') return refuse(io, 'store-unavailable');
  const current = listed.records.find((record) => record.workOrderId === workOrderId);
  if (current === undefined) return refuse(io, 'not-found');
  const result = await store.drop(workOrderId, current.runId, 'operator-drop', nowOf(options));
  if (result.outcome === 'updated' || result.outcome === 'unchanged') {
    const { startCalledAtIso, settledAtIso } = result.record;
    return print(io, { outcome: 'dropped', pending: startCalledAtIso !== null && settledAtIso === null }, 0);
  }
  const unavailable = result.outcome === 'unreadable' || result.outcome === 'unavailable';
  return refuse(io, unavailable ? 'store-unavailable' : result.outcome);
}

const wantsHelp = (argv: readonly string[]): boolean => argv.includes('--help') || argv.includes('-h');

function storeOf(options: ConductorCliOptions): WaitingStartStorePort | null {
  const { stateDir } = options;
  return stateDir === undefined || stateDir.trim() === '' ? null : new WaitingStartStoreAdapter({ stateDir });
}

export async function releaseStartCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  if (wantsHelp(argv)) {
    io.stdout(`${CONDUCTOR_HELP}\n`);
    return 0;
  }
  const parsed = parseArgs(argv);
  if (parsed.kind === 'usage') return usage(io, 'conductor release-start: usage');
  const store = storeOf(options);
  if (store === null) {
    return usage(io, 'conductor release-start needs a durable state directory (--state-dir or FLEET_STATE_DIR)');
  }
  return parsed.kind === 'drop'
    ? await drop(parsed.workOrderId, io, options, store)
    : await release(parsed.flags, io, runtime, options, store);
}

export async function waitingStartsCommand(
  argv: readonly string[],
  io: CliIo,
  options: ConductorCliOptions,
): Promise<number> {
  if (wantsHelp(argv)) {
    io.stdout(`${CONDUCTOR_HELP}\n`);
    return 0;
  }
  if (argv.length > 0) return usage(io, 'conductor waiting-starts takes no arguments');
  const store = storeOf(options);
  if (store === null) {
    return usage(io, 'conductor waiting-starts needs a durable state directory (--state-dir or FLEET_STATE_DIR)');
  }
  const listed = await store.list();
  return listed.outcome === 'ok'
    ? print(io, { outcome: 'ok', records: listed.records }, 0)
    : refuse(io, 'store-unavailable');
}
