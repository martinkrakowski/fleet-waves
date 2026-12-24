/**
 * The lock one relay gate evaluation holds on its worktree key: a module-level
 * set inside this process, and a symlink on the relay host whose target names
 * the owning process. Creating a symlink is atomic and carries the owner.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';

const STALE_AFTER_MS = 2 * 60 * 60 * 1000;
/** The lock is level one, its claim level two; a claim met beyond the last level is left as it is. */
const MAX_TAKEOVER_LEVELS = 3;
const UNKNOWN = 'unknown';
const OWNER_PATTERN =
  /^v1:([A-Za-z0-9._-]+):(\d+|unknown):([1-9]\d*):([A-Za-z0-9._-]+):(\d+):[A-Za-z0-9._-]+$/;
const FIELD_PATTERN = /^[A-Za-z0-9._-]+$/;

const heldKeys = new Set<string>();

export interface RelayGateLockRequest {
  /** The relay host the worktree lives on; part of the in-process key. */
  readonly relayHost: string;
  readonly worktreePath: string;
  readonly nowMs: () => number;
  readonly timeoutMs: number;
}

export type RelayGateLock =
  | { readonly state: 'owned'; readonly release: () => Promise<void> }
  | { readonly state: 'held' | 'stale' | 'unreadable' };

interface Identity {
  readonly host: string;
  readonly pidns: string;
  readonly boot: string;
}

interface Owner extends Identity {
  readonly pid: number;
  readonly epochMs: number;
}

interface LockContext {
  readonly executor: CommandExecutorPort;
  readonly request: RelayGateLockRequest;
  readonly identity: Identity;
  readonly own: string;
}

function readBootId(): string {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return FIELD_PATTERN.test(boot) ? boot : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}

function readPidNamespace(): string {
  try {
    return /\[(\d+)\]/.exec(readlinkSync('/proc/self/ns/pid'))?.[1] ?? UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}

function localIdentity(): Identity {
  return {
    host: hostname().replace(/[^A-Za-z0-9._-]/g, '-') || UNKNOWN,
    pidns: readPidNamespace(),
    boot: readBootId(),
  };
}

function parseOwner(text: string): Owner | null {
  const match = OWNER_PATTERN.exec(text);
  if (match === null) {
    return null;
  }
  const [, host = '', pidns = '', pid = '', boot = '', epochMs = ''] = match;
  return { host, pidns, pid: Number(pid), boot, epochMs: Number(epochMs) };
}

function processIsDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as { code?: unknown }).code === 'ESRCH';
  }
}

/** Whether the owning process is certainly gone. Anything uncertain counts as alive. */
function ownerIsGone(owner: Owner, identity: Identity): boolean {
  const readable = [identity.boot, identity.pidns, owner.boot, owner.pidns];
  if (owner.host !== identity.host || readable.includes(UNKNOWN)) {
    return false;
  }
  if (owner.boot !== identity.boot) {
    return true;
  }
  if (owner.pidns !== identity.pidns) {
    return false;
  }
  // Our own pid outside the in-process set is a lock this process did not release.
  return owner.pid === process.pid || processIsDead(owner.pid);
}

async function succeeded(context: LockContext, argv: readonly string[]): Promise<string | null> {
  const run = await context.executor.run(argv, { timeoutMs: context.request.timeoutMs });
  const ok = run?.exitCode === 0 && run.error === undefined && typeof run.stdout === 'string';
  return ok ? run.stdout : null;
}

async function readOwnerText(context: LockContext, path: string): Promise<string | null> {
  const stdout = await succeeded(context, ['readlink', '--', path]);
  return stdout === null ? null : stdout.replace(/\n$/, '');
}

/** Creates the link, or confirms it is already ours when the answer was lost. */
async function createLink(context: LockContext, path: string): Promise<boolean> {
  if ((await succeeded(context, ['ln', '-s', '-T', '--', context.own, path])) !== null) {
    return true;
  }
  return (await readOwnerText(context, path)) === context.own;
}

async function removeLink(context: LockContext, path: string): Promise<boolean> {
  return (await succeeded(context, ['rm', '-f', '--', path])) !== null;
}

function claimPathOf(path: string, staleText: string): string {
  return `${path}.t-${createHash('sha256').update(staleText).digest('hex').slice(0, 16)}`;
}

/**
 * Creates the claim link. A claim whose owner is gone is replaced the same way as a lock, by a claim on the
 * claim, as far as the last level.
 */
async function createClaim(context: LockContext, claimPath: string, level: number): Promise<boolean> {
  if (await createLink(context, claimPath)) {
    return true;
  }
  if (level >= MAX_TAKEOVER_LEVELS) {
    return false;
  }
  const text = await readOwnerText(context, claimPath);
  const owner = text === null ? null : parseOwner(text);
  if (text === null || owner === null || !ownerIsGone(owner, context.identity)) {
    return false;
  }
  return takeOver(context, claimPath, text, level + 1);
}

/** Replaces a gone owner's link; only the creator of the claim link may remove it. */
async function takeOver(context: LockContext, path: string, staleText: string, level: number): Promise<boolean> {
  const claimPath = claimPathOf(path, staleText);
  if (!(await createClaim(context, claimPath, level))) {
    return false;
  }
  try {
    if ((await readOwnerText(context, path)) !== staleText) {
      return false;
    }
    return (await removeLink(context, path)) && (await createLink(context, path));
  } finally {
    await removeLink(context, claimPath);
  }
}

/** Held, or stale when the owner took it more than two hours ago. */
function heldSince(context: LockContext, owner: Owner): 'held' | 'stale' {
  return Math.abs(context.request.nowMs() - owner.epochMs) > STALE_AFTER_MS ? 'stale' : 'held';
}

/**
 * The state after a takeover that did not succeed. A lock that changed or went away is another evaluation at
 * work, whatever the age of the gone owner; an unchanged one is as old as the claim that blocks it.
 */
async function afterFailedTakeOver(
  context: LockContext,
  lockPath: string,
  text: string,
  owner: Owner,
): Promise<'held' | 'stale'> {
  if ((await readOwnerText(context, lockPath)) !== text) {
    return 'held';
  }
  const claimText = await readOwnerText(context, claimPathOf(lockPath, text));
  const claimant = claimText === null ? null : parseOwner(claimText);
  return heldSince(context, claimant ?? owner);
}

async function lockOnHost(context: LockContext, lockPath: string): Promise<RelayGateLock['state']> {
  if ((await succeeded(context, ['ln', '-s', '-T', '--', context.own, lockPath])) !== null) {
    return 'owned';
  }
  const text = await readOwnerText(context, lockPath);
  if (text === context.own) {
    return 'owned';
  }
  const owner = text === null ? null : parseOwner(text);
  if (text === null || owner === null) {
    return 'unreadable';
  }
  if (!ownerIsGone(owner, context.identity)) {
    return heldSince(context, owner);
  }
  return (await takeOver(context, lockPath, text, 1)) ? 'owned' : await afterFailedTakeOver(context, lockPath, text, owner);
}

/** Removes our own lock only. A failure here never changes the gate's result. */
async function releaseOnHost(context: LockContext, lockPath: string): Promise<void> {
  try {
    if ((await readOwnerText(context, lockPath)) === context.own) {
      await removeLink(context, lockPath);
    }
  } catch {
    // The next evaluation takes over a lock this process left behind.
  }
}

export async function acquireRelayGateLock(
  executor: CommandExecutorPort,
  request: RelayGateLockRequest,
): Promise<RelayGateLock> {
  const key = `${request.relayHost}\0${request.worktreePath}`;
  if (heldKeys.has(key)) {
    return { state: 'held' };
  }
  heldKeys.add(key);
  let owned = false;
  try {
    const identity = localIdentity();
    const own = [
      'v1',
      identity.host,
      identity.pidns,
      String(process.pid),
      identity.boot,
      String(Math.trunc(request.nowMs())),
      randomBytes(8).toString('hex'),
    ].join(':');
    const context: LockContext = { executor, request, identity, own };
    const lockPath = `${request.worktreePath}.lock`;
    const state = await lockOnHost(context, lockPath);
    if (state !== 'owned') {
      return { state };
    }
    owned = true;
    return {
      state,
      release: async () => {
        await releaseOnHost(context, lockPath);
        heldKeys.delete(key);
      },
    };
  } finally {
    if (!owned) {
      heldKeys.delete(key);
    }
  }
}
