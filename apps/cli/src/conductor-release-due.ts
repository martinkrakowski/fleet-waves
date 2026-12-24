/**
 * `fleet-v2 conductor release-due`: a read-only check of whether a conductor
 * release is due. It gathers facts through existing read ports and hands them
 * to the pure `decideReleaseDue`; it never releases, restarts, writes a lock
 * or mutates state, and it never fetches (the caller fetches origin/main
 * first). It prints one JSON document on stdout. Exit 0 only for the one due
 * reason, 1 for every other outcome, 2 for usage errors.
 *
 * Every fact failure is a typed field, never a throw and never a due. The
 * release lock is read only through `peekAnyOpenOperation`; a live conductor
 * driver lease is deliberately not read. Git output is parsed into a sha and
 * is never copied anywhere else.
 */

import { types } from 'node:util';

import { resolveMergePolicy, type PolicySection } from '@fleet/installation';
import {
  DEFAULT_BASE_BRANCH,
  ForgeReadAdapter,
  LocalExecutor,
  ReleaseStoreAdapter,
  classifyBaseCi,
  decideReleaseDue,
  type CommandExecutorPort,
  type ForgeReadPort,
  type ReleaseDueDecision,
  type ReleaseStorePort,
} from '@fleet/work-execution';

import { runGhSubprocess } from './composition/subprocess.js';
import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP } from './conductor.js';
import { GH_BINARY_CANDIDATES } from './gh-binary.js';
import type { CliIo } from './index.js';
import { parseConfiguredCliPath } from './release.js';

const DEFAULT_MIN_INTERVAL_MINUTES = 30;
const MAX_MIN_INTERVAL_MINUTES = 10_080;
const MAX_CHECKOUT_LENGTH = 4096;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 256;
const FORGE_TIMEOUT_MS = 30_000;
const HEX_40 = /^[0-9a-f]{40}$/;
const GIT_STDOUT = /^[0-9a-f]{40}\n?$/;
const ACTIONS = ['install', 'swap', 'rollback'] as const;

/** Test seams; production defaults are the real adapters and the system clock. */
export interface ReleaseDueOptions {
  readonly store?: Pick<ReleaseStorePort, 'list' | 'peekAnyOpenOperation'>;
  readonly executor?: CommandExecutorPort;
  readonly forgeRead?: Pick<ForgeReadPort, 'readBaseBranchCiState'>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => string;
}

interface ReleaseDueFlags {
  readonly checkout: string | undefined;
  readonly minIntervalMinutes: number;
}

type Parsed = { readonly kind: 'help' } | { readonly kind: 'usage' } | { readonly kind: 'flags'; readonly flags: ReleaseDueFlags };

/** An absolute path without empty, `.` or `..` segments and without NUL. */
function lexicalCheckout(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CHECKOUT_LENGTH) return false;
  if (!value.startsWith('/') || value.includes('\0')) return false;
  const segments = value.split('/');
  for (let index = 1; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === '' || segment === '.' || segment === '..') return false;
  }
  return true;
}

function parseFlags(argv: readonly string[]): Parsed {
  if (argv.includes('--help') || argv.includes('-h')) return { kind: 'help' };
  let checkout: string | undefined;
  let minutes: number | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) return { kind: 'usage' };
    if (flag === '--checkout') {
      if (checkout !== undefined || !lexicalCheckout(value)) return { kind: 'usage' };
      checkout = value;
    } else if (flag === '--min-interval-minutes') {
      if (minutes !== undefined || !/^[0-9]{1,5}$/.test(value)) return { kind: 'usage' };
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed > MAX_MIN_INTERVAL_MINUTES) return { kind: 'usage' };
      minutes = parsed;
    } else {
      return { kind: 'usage' };
    }
  }
  return { kind: 'flags', flags: { checkout, minIntervalMinutes: minutes ?? DEFAULT_MIN_INTERVAL_MINUTES } };
}

function emit(io: CliIo, decision: ReleaseDueDecision): number {
  io.stdout(`${JSON.stringify(decision)}\n`);
  return decision.due ? 0 : 1;
}

interface InstalledFacts {
  readonly installedStatus: 'read' | 'absent' | 'unreadable';
  readonly installedSha: string | null;
  readonly builtAtIso: string | null;
}

async function readInstalled(store: Pick<ReleaseStorePort, 'list'>, root: string): Promise<InstalledFacts> {
  try {
    const listing = await store.list({ root });
    if (listing.outcome !== 'read') return { installedStatus: 'unreadable', installedSha: null, builtAtIso: null };
    const build = listing.current === null ? undefined : listing.builds.find((entry) => entry.sha === listing.current);
    if (build === undefined) return { installedStatus: 'absent', installedSha: null, builtAtIso: null };
    return { installedStatus: 'read', installedSha: build.sha, builtAtIso: build.builtAtIso };
  } catch {
    return { installedStatus: 'unreadable', installedSha: null, builtAtIso: null };
  }
}

async function readLock(
  store: Pick<ReleaseStorePort, 'peekAnyOpenOperation'>,
  root: string,
): Promise<readonly { readonly action: string; readonly outcome: 'open' | 'none' | 'unreadable' }[]> {
  const out: { action: string; outcome: 'open' | 'none' | 'unreadable' }[] = [];
  for (const action of ACTIONS) {
    let outcome: 'open' | 'none' | 'unreadable' = 'unreadable';
    try {
      if (typeof store.peekAnyOpenOperation === 'function') {
        const peek = (await store.peekAnyOpenOperation({ root, action })) as { outcome?: unknown } | null;
        const seen = typeof peek === 'object' && peek !== null ? peek.outcome : undefined;
        if (seen === 'open' || seen === 'none' || seen === 'unreadable') outcome = seen;
      }
    } catch {
      outcome = 'unreadable';
    }
    out.push({ action, outcome });
  }
  return out;
}

async function readOrigin(
  executor: CommandExecutorPort,
  checkout: string | undefined,
): Promise<{ originStatus: 'read' | 'absent' | 'unreadable'; originMainSha: string | null }> {
  if (checkout === undefined) return { originStatus: 'absent', originMainSha: null };
  try {
    const result = await executor.run(['git', '-C', checkout, 'rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], {
      timeoutMs: GIT_TIMEOUT_MS,
      maxBufferBytes: GIT_MAX_BUFFER_BYTES,
    });
    if (result.exitCode === 0 && result.signal === null && GIT_STDOUT.test(result.stdout)) {
      return { originStatus: 'read', originMainSha: result.stdout.slice(0, 40) };
    }
  } catch {
    // fall through to unreadable
  }
  return { originStatus: 'unreadable', originMainSha: null };
}

function ownData(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null || types.isProxy(record)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

type GateFacts = { gateStatus: 'read' | 'mismatched' | 'unreadable'; gateHeadSha: string | null; gateState: string | null };
const GATE_UNREADABLE: GateFacts = { gateStatus: 'unreadable', gateHeadSha: null, gateState: null };

/**
 * The gate for the exact origin sha, read through the forge's base-branch CI
 * read and classified like the sentinel does. A head that differs from the
 * sha under decision is `mismatched`, never a pass for the wrong commit.
 */
async function readGate(
  options: ReleaseDueOptions,
  originMainSha: string | null,
  runtime: FleetCliRuntime,
): Promise<GateFacts> {
  if (originMainSha === null || !HEX_40.test(originMainSha)) return GATE_UNREADABLE;
  try {
    const installation = runtime.installation as { forge?: unknown; policy?: unknown } | undefined;
    const owner = ownData(installation?.forge, 'owner');
    const repo = ownData(installation?.forge, 'repo');
    const mode = ownData(installation?.forge, 'mode');
    if ((mode !== undefined && mode !== 'github') || typeof owner !== 'string' || typeof repo !== 'string') return GATE_UNREADABLE;
    const policy = resolveMergePolicy(installation?.policy as PolicySection | undefined);
    if (policy.outcome !== 'resolved') return GATE_UNREADABLE;
    const entry = policy.repositories.find((candidate) => candidate.repositoryKey === `${owner}/${repo}`);
    const requiredChecks = entry?.requiredContexts ?? [];
    if (requiredChecks.length === 0) return GATE_UNREADABLE;
    const forgeRead =
      options.forgeRead ??
      new ForgeReadAdapter({ owner, repo, runGh: (args, ghTimeoutMs) => runGhSubprocess(args, GH_BINARY_CANDIDATES, undefined, ghTimeoutMs) });
    if (typeof forgeRead.readBaseBranchCiState !== 'function') return GATE_UNREADABLE;
    const answer = await forgeRead.readBaseBranchCiState({
      baseBranch: DEFAULT_BASE_BRANCH,
      requiredChecks,
      repository: { owner, repo },
      timeoutMs: FORGE_TIMEOUT_MS,
    });
    const classified = classifyBaseCi(answer, types.isProxy, DEFAULT_BASE_BRANCH);
    if (classified.state === 'unknown' || classified.headSha === null) return GATE_UNREADABLE;
    const gateState = classified.state === 'green' ? 'passed' : classified.state === 'red' ? 'failed' : 'pending';
    return {
      gateStatus: classified.headSha === originMainSha ? 'read' : 'mismatched',
      gateHeadSha: classified.headSha,
      gateState,
    };
  } catch {
    return GATE_UNREADABLE;
  }
}

function releaseRoot(runtime: FleetCliRuntime): string | null {
  try {
    const cliPath = ownData(ownData(runtime.installation, 'daemon'), 'cliPath');
    const parsed = parseConfiguredCliPath(cliPath);
    return parsed.outcome === 'ok' ? parsed.root : null;
  } catch {
    return null;
  }
}

export async function releaseDueCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ReleaseDueOptions = {},
): Promise<number> {
  const parsed = parseFlags(argv);
  if (parsed.kind === 'help') {
    io.stdout(`${CONDUCTOR_HELP}\n`);
    return 0;
  }
  if (parsed.kind === 'usage') {
    io.stderr(`conductor release-due: usage\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const env = options.env ?? process.env;
  const rawCheckout = parsed.flags.checkout ?? env.FLEET_RELEASE_CHECKOUT;
  const checkout = rawCheckout !== undefined && lexicalCheckout(rawCheckout) ? rawCheckout : undefined;
  const root = releaseRoot(runtime);
  if (root === null) {
    return emit(io, { due: false, reason: 'installed-unknown' });
  }
  const store = options.store ?? new ReleaseStoreAdapter();
  const executor = options.executor ?? new LocalExecutor();
  const installed = await readInstalled(store, root);
  const openOperations = await readLock(store, root);
  const origin = await readOrigin(executor, checkout);
  const gate = await readGate(options, origin.originMainSha, runtime);
  let nowIso: unknown;
  try {
    nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  } catch {
    nowIso = null;
  }
  let decision: ReleaseDueDecision;
  try {
    decision = decideReleaseDue(
      { ...installed, ...origin, ...gate, openOperations, nowIso, minIntervalMs: parsed.flags.minIntervalMinutes * 60_000 },
      types.isProxy,
    );
  } catch {
    decision = { due: false, reason: 'invalid-facts' };
  }
  return emit(io, decision);
}
