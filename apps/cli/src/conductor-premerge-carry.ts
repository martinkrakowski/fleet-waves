/**
 * `fleet-v2 conductor premerge carry --pr <n> --reviewed-head <sha> [--chain <sha>...] [--git-dir <path>]`:
 * a read-only verdict on whether a pull request head moved from a reviewed
 * head only by pure merges of the base branch (a chain of at most three).
 *
 * It reuses the pure qualifier `qualifyBaseMergeCarry` (through
 * `qualifyBaseMergeCarryChain`): per link a 2-parent merge whose first parent
 * is the previous head, whose second parent is on the base branch, whose tree
 * equals the clean automatic merge tree, and whose PR-own changed paths equal
 * the reviewed head's. Only the final head's CI counts.
 *
 * Commits are read from a git directory (`--git-dir`, default the conductor
 * mirror `<stateDir>/mirrors/<digest>.git`). The command never fetches: the
 * caller fetches the PR head and the base branch first. It changes no ref, no
 * journal, no store and no worktree. The clean-merge tree that `git merge-tree
 * --write-tree` computes is written into a throwaway object store (the git
 * directory's objects are an alternate), removed afterwards.
 *
 * Output is exactly one JSON document, `{ carry, reason }`, with a typed
 * reason code and no free text. Exit `0` carry, `1` refused or unknown, `2`
 * usage. Unknown evidence is never a carry.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { types } from 'node:util';

import { resolveConductorPolicy } from '@fleet/installation';
import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import {
  LocalExecutor,
  RECEIPT_CARRY_MAX_CHAIN_LINKS,
  RECEIPT_CARRY_MAX_PATHS,
  gitFolderMayMerge,
  mergeQueueRepositoryDigest,
  parseBaseBranch,
  pinnedGitFolderArgv,
  qualifyBaseMergeCarryChain,
  readCarryCi,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import { attestationCiRule } from './conductor-premerge-attest.js';
import type { CliIo } from './index.js';

const SHA_40 = /^[0-9a-f]{40}$/;
const GIT_TIMEOUT_MS = 30_000;
const MAX_GIT_OUTPUT_BYTES = 8 * 1024 * 1024;

const CARRY_USAGE = `Usage: fleet-v2 conductor premerge carry --pr <n> --reviewed-head <sha> [--chain <sha>...] [--git-dir <path>]
  Read-only verdict: did the PR head move from the reviewed head only by pure merges of the base
  branch (at most 3 links; --chain lists the intermediate heads in order)? Commits are read from
  --git-dir (default: the conductor mirror under the state directory). It never fetches: fetch the
  PR head and the base branch into that git directory first. Prints {"carry","reason"}; exit 0
  carry, 1 refused or unknown, 2 usage.`;

export interface PremergeCarryFlags {
  readonly pr: number;
  readonly reviewedHead: string;
  readonly chain: readonly string[];
  /** The absolute `--git-dir`, or undefined for the default mirror. */
  readonly gitDir: string | undefined;
}

function usageError(io: CliIo, message: string): null {
  io.stderr(`${message}\n${CARRY_USAGE}\n${CONDUCTOR_HELP}\n`);
  return null;
}

/** Split `--name=value` / `--name value` into the flag name and an inline value (undefined when separate). */
function splitFlag(token: string): { name: string; inline: string | undefined } {
  const eq = token.indexOf('=');
  return eq === -1 ? { name: token, inline: undefined } : { name: token.slice(0, eq), inline: token.slice(eq + 1) };
}

const VALUE_FLAGS = ['--pr', '--reviewed-head', '--chain', '--git-dir'] as const;

type ParsedValues = { pr?: string; reviewedHead?: string; gitDir?: string; chain: string[] };

function recordValue(values: ParsedValues, name: string, value: string): string | undefined {
  if (name === '--chain') {
    values.chain.push(value);
    return undefined;
  }
  const key = name === '--pr' ? 'pr' : name === '--reviewed-head' ? 'reviewedHead' : 'gitDir';
  if (values[key] !== undefined) {
    return `conductor premerge carry: ${name} given more than once`;
  }
  values[key] = value;
  return undefined;
}

/** The raw flag values, or a usage message. */
function collectValues(argv: readonly string[]): ParsedValues | string {
  const values: ParsedValues = { chain: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    const { name, inline } = splitFlag(token);
    if (!(VALUE_FLAGS as readonly string[]).includes(name)) {
      return token.startsWith('--')
        ? 'conductor premerge carry: unknown or unsupported flag'
        : 'conductor premerge carry takes no positional arguments';
    }
    let value = inline;
    if (value === undefined) {
      index += 1;
      value = argv[index];
      if (value === undefined || value.startsWith('--')) {
        return `conductor premerge carry: ${name} requires a value`;
      }
    }
    const error = recordValue(values, name, value);
    if (error !== undefined) {
      return error;
    }
  }
  return values;
}

/**
 * The flag reader: `--pr <n>` (positive safe integer) and `--reviewed-head
 * <sha>` (40 lowercase hex) are required and given at most once; `--chain
 * <sha>` is optional and repeatable; `--git-dir <path>` is optional and given
 * at most once. Anything else is a usage error: a message on stderr and
 * `null`. `O(argv.length)`.
 */
export function readPremergeCarryFlags(argv: readonly string[], io: CliIo): PremergeCarryFlags | null {
  const values = collectValues(argv);
  if (typeof values === 'string') {
    return usageError(io, values);
  }
  if (values.pr === undefined || !/^[1-9][0-9]*$/.test(values.pr) || !Number.isSafeInteger(Number(values.pr))) {
    return usageError(io, 'conductor premerge carry requires --pr <positive integer>');
  }
  if (values.reviewedHead === undefined || !SHA_40.test(values.reviewedHead)) {
    return usageError(io, 'conductor premerge carry requires --reviewed-head <40 lowercase hex characters>');
  }
  if (!values.chain.every((sha) => SHA_40.test(sha))) {
    return usageError(io, 'conductor premerge carry: --chain takes 40 lowercase hex characters');
  }
  if (values.gitDir !== undefined && (values.gitDir === '' || values.gitDir.includes('\0'))) {
    return usageError(io, 'conductor premerge carry: --git-dir requires a path');
  }
  return {
    pr: Number(values.pr),
    reviewedHead: values.reviewedHead,
    chain: values.chain,
    gitDir: values.gitDir === undefined ? undefined : resolve(values.gitDir),
  };
}

/** One head move's evidence request. */
export interface CarryEvidenceRequest {
  readonly gitDir: string;
  readonly reviewedHeadSha: string;
  readonly newHeadSha: string;
  readonly baseBranch: string;
}

/** Injectable seams; production reads git through `LocalExecutor` and detects Proxies with `types.isProxy`. */
export interface PremergeCarryDeps {
  readonly readCarryEvidence?: (request: CarryEvidenceRequest) => Promise<unknown>;
  readonly readReviewedHeadPaths?: (
    gitDir: string,
    reviewedHeadSha: string,
    baseBranch: string,
  ) => Promise<readonly string[] | null>;
  readonly isProxy?: IsProxy;
}

export type GitResult = { readonly exitCode: number | null; readonly stdout: string; readonly clean: boolean };

/** One git call that names the git directory, carries the shared settings and reads each commit as it was recorded. */
export async function runGit(
  gitDir: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
): Promise<GitResult | null> {
  try {
    const outcome = await new LocalExecutor().run(pinnedGitFolderArgv(gitDir, args), {
      cwd: gitDir,
      ...(env !== undefined ? { env } : {}),
      timeoutMs: GIT_TIMEOUT_MS,
      maxBufferBytes: MAX_GIT_OUTPUT_BYTES,
    });
    return {
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      clean: outcome.signal === null && outcome.error === undefined,
    };
  } catch {
    return null;
  }
}

async function singleSha(gitDir: string, args: readonly string[]): Promise<string | null> {
  const outcome = await runGit(gitDir, args);
  if (outcome === null || !outcome.clean || outcome.exitCode !== 0) {
    return null;
  }
  const first = (outcome.stdout.split('\n')[0] ?? '').trim();
  return SHA_40.test(first) ? first : null;
}

/** Changed paths, capped at one over the qualifier's limit so a wide PR reads as too wide, not as unreadable. */
async function changedPaths(gitDir: string, range: string): Promise<readonly string[] | null> {
  const outcome = await runGit(gitDir, [
    'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', range, '--',
  ]);
  if (outcome === null || !outcome.clean || outcome.exitCode !== 0) {
    return null;
  }
  if (outcome.stdout.length > 0 && !outcome.stdout.endsWith('\0')) {
    return null;
  }
  return outcome.stdout.split('\0').filter((entry) => entry.length > 0).slice(0, RECEIPT_CARRY_MAX_PATHS + 1);
}

async function parentsOf(gitDir: string, sha: string): Promise<readonly string[] | null> {
  const outcome = await runGit(gitDir, ['rev-list', '--parents', '-n', '1', sha]);
  if (outcome === null || !outcome.clean || outcome.exitCode !== 0) {
    return null;
  }
  const [self, ...parents] = outcome.stdout.trim().split(/\s+/);
  return self === sha && parents.every((parent) => SHA_40.test(parent)) ? parents : null;
}

export async function isAncestor(gitDir: string, ancestor: string, ref: string): Promise<boolean | null> {
  const outcome = await runGit(gitDir, ['merge-base', '--is-ancestor', ancestor, ref]);
  if (outcome === null || !outcome.clean) {
    return null;
  }
  return outcome.exitCode === 0 ? true : outcome.exitCode === 1 ? false : null;
}

/**
 * The clean automatic merge tree of two commits, or '' when unknown. Git
 * writes the tree objects into a throwaway object store that borrows the git
 * directory's objects as an alternate, so the target is never written.
 */
async function automaticMergeTree(gitDir: string, first: string, second: string): Promise<string> {
  let scratch: string | null = null;
  try {
    const path = await runGit(gitDir, ['rev-parse', '--git-path', 'objects']);
    const relative = path !== null && path.clean && path.exitCode === 0 ? path.stdout.trim() : '';
    if (relative === '') {
      return '';
    }
    scratch = await mkdtemp(join(tmpdir(), 'carry-objects-'));
    const merged = await runGit(gitDir, ['merge-tree', '--write-tree', first, second], {
      PATH: process.env.PATH ?? '',
      HOME: scratch,
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(gitDir, relative),
    });
    return merged !== null && merged.clean && merged.exitCode === 0 ? (merged.stdout.split('\n')[0] ?? '').trim() : '';
  } catch {
    return '';
  } finally {
    if (scratch !== null) {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * The default evidence read: read-only git argv against one git directory; every failure is a `null` field. A git
 * directory whose own configuration is not trusted or changes merges gives no evidence.
 */
export async function readGitDirEvidence(request: CarryEvidenceRequest): Promise<unknown> {
  const { gitDir, reviewedHeadSha, newHeadSha, baseBranch } = request;
  if (!(await gitFolderMayMerge(new LocalExecutor(), gitDir, GIT_TIMEOUT_MS))) {
    return {
      ok: true, newHeadParents: null, newHeadTreeSha: null, prChangedPaths: null,
      secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null,
    };
  }
  const baseRef = `refs/heads/${baseBranch}`;
  const parents = await parentsOf(gitDir, newHeadSha);
  const newHeadTreeSha = await singleSha(gitDir, ['rev-parse', `${newHeadSha}^{tree}`]);
  const prChangedPaths = await changedPaths(gitDir, `${baseRef}...${newHeadSha}`);
  const second = parents !== null && parents.length === 2 ? (parents[1] as string) : null;
  const base = { ok: true, newHeadParents: parents, newHeadTreeSha, prChangedPaths };
  if (second === null) {
    return { ...base, secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null };
  }
  const mergedLine = await automaticMergeTree(gitDir, reviewedHeadSha, second);
  return {
    ...base,
    secondParentOnBase: await isAncestor(gitDir, second, baseRef),
    mainRangeBaseSha: await singleSha(gitDir, ['merge-base', reviewedHeadSha, second]),
    automaticMergeTreeSha: SHA_40.test(mergedLine) ? mergedLine : null,
  };
}

export async function readGitDirReviewedHeadPaths(
  gitDir: string,
  reviewedHeadSha: string,
  baseBranch: string,
): Promise<readonly string[] | null> {
  return await changedPaths(gitDir, `refs/heads/${baseBranch}...${reviewedHeadSha}`);
}

/** Await one port call; a throw or rejection reads as "no answer" (`undefined`), never an escape. */
async function safely(call: () => Promise<unknown> | unknown): Promise<unknown> {
  try {
    return await call();
  } catch {
    return undefined;
  }
}

function snapshotOf(value: unknown, isProxy: IsProxy, maxArrayLength = 1024, maxNodes = 4096): ReturnType<typeof snapshotPlainData> {
  return snapshotPlainData(value, isProxy, { maxArrayLength, maxNodes });
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function plainOf(value: unknown, isProxy: IsProxy): unknown {
  const snapshot = snapshotOf(value, isProxy);
  const record = snapshot.ok ? recordOf(snapshot.value) : null;
  if (record === null) {
    throw new Error('invalid-port-answer');
  }
  return record;
}

/** The forge repository of the installation, as `forgeRepositoryOf` in the conductor wiring decides it. */
export function forgeRepositoryOf(
  installation: FleetCliRuntime['installation'],
): { readonly owner: string; readonly repo: string } | undefined {
  const forge = installation?.forge;
  if (forge === undefined) {
    return undefined;
  }
  if ('mode' in forge) {
    return forge.mode === 'github' ? { owner: forge.owner, repo: forge.repo } : undefined;
  }
  return { owner: forge.owner, repo: forge.repo };
}

export type Verdict = { readonly carry: boolean; readonly reason: string };

/** The open PR's head and base branch, or the verdict that stops the command. */
export async function readOpenPullRequest(
  runtime: FleetCliRuntime,
  pr: number,
  isProxy: IsProxy,
): Promise<{ ok: true; headSha: string; baseBranch: string } | { ok: false; verdict: Verdict }> {
  const unknown: Verdict = { carry: false, reason: 'unknown-evidence' };
  const raw = await safely(() => runtime.execution.forgeRead.readPullRequest({ ref: { kind: 'number', number: pr } }));
  if (raw === undefined) {
    return { ok: false, verdict: unknown };
  }
  const snapshot = snapshotOf(raw, isProxy);
  if (!snapshot.ok) {
    return { ok: false, verdict: { carry: false, reason: 'invalid-input' } };
  }
  const result = recordOf(snapshot.value);
  const pull = result === null ? null : recordOf(result.pullRequest);
  if (result === null || result.outcome !== 'found' || pull === null || pull.state !== 'open') {
    return { ok: false, verdict: unknown };
  }
  const baseBranch = parseBaseBranch(pull.baseRef);
  if (typeof pull.headSha !== 'string' || !SHA_40.test(pull.headSha) || baseBranch === undefined) {
    return { ok: false, verdict: unknown };
  }
  return { ok: true, headSha: pull.headSha, baseBranch };
}

/** The longest wait for the whole CI answer of one head, every read together. */
export const FINAL_CI_LIMIT_MS = 60_000;

/**
 * The final head's CI as the qualifier reads it; anything but a clean read of that exact head within `limitMs` is
 * `unknown`. With `attestAllowOldQualityFindings` off no detail can excuse a red head, so unreadable ones leave it `failed`.
 */
export async function readFinalCi(
  runtime: FleetCliRuntime,
  pullRequest: number,
  headSha: string,
  isProxy: IsProxy,
  limitMs: number = FINAL_CI_LIMIT_MS,
): Promise<string> {
  const ciStatePort = runtime.conductor?.ciState;
  const reader = ciStatePort?.readHeadCiState;
  if (typeof reader !== 'function') {
    return 'unknown';
  }
  const detailsPort = runtime.conductor?.ciFailureDetails;
  const hasDetails = typeof detailsPort?.readHeadCiFailureDetails === 'function';
  const allowOldFindings = resolveConductorPolicy(runtime.installation?.policy).attestAllowOldQualityFindings;
  const read = readCarryCi(
    {
      ciState: {
        readHeadCiState: async (request) => {
          const raw = await safely(() => reader.call(ciStatePort, request));
          return plainOf(raw, isProxy) as {
            headSha: string;
            state: 'passed' | 'failed' | 'pending' | 'unknown';
            reason: 'read' | 'not-configured' | 'invalid-head' | 'unreadable' | 'head-moved';
          };
        },
      },
      ...(hasDetails
        ? {
            ciFailureDetails: {
              readHeadCiFailureDetails: async (request) => {
                const raw = await safely(() => detailsPort.readHeadCiFailureDetails(request));
                return plainOf(raw, isProxy) as {
                  headSha: string;
                  failureClass: 'quality-only' | 'other' | 'pending' | 'unknown';
                  issues: readonly { rule: string; filePath: string | null; line: number | null; message: string }[];
                  failedChecks?: readonly string[];
                  qualityOnChangedLines?: 'some' | 'none' | 'unknown';
                  qualityCheckRequired?: boolean | 'unknown';
                  mustPassPassed?: boolean;
                };
              },
            },
          }
        : {}),
      readCiRule: () => attestationCiRule(runtime),
      attestAllowOldQualityFindings: allowOldFindings,
    },
    headSha,
    pullRequest,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'unknown'>((resolveLate) => {
    timer = setTimeout(() => resolveLate('unknown'), Math.max(0, limitMs));
  });
  const state = await Promise.race([read, late]).finally(() => clearTimeout(timer));
  if (state === 'quality-unreadable' && allowOldFindings !== true) {
    return 'failed';
  }
  if (state === 'passed' || state === 'failed' || state === 'pending') {
    return state;
  }
  return 'unknown';
}

/** One link's qualifier input; null evidence the qualifier would call hostile is `unknown-evidence` instead. */
export type LinkRead = { ok: true; link: Record<string, unknown> } | { ok: false; verdict: Verdict };

export async function readLink(
  request: CarryEvidenceRequest,
  deps: Required<Pick<PremergeCarryDeps, 'readCarryEvidence' | 'readReviewedHeadPaths' | 'isProxy'>>,
  context: { readonly pr: number; readonly nowIso: string; readonly ci: string },
): Promise<LinkRead> {
  const unknown: LinkRead = { ok: false, verdict: { carry: false, reason: 'unknown-evidence' } };
  const evidenceRaw = await safely(() => deps.readCarryEvidence(request));
  const lanePathsRaw = await safely(() => deps.readReviewedHeadPaths(request.gitDir, request.reviewedHeadSha, request.baseBranch));
  if (evidenceRaw === undefined || lanePathsRaw === undefined || lanePathsRaw === null) {
    return unknown;
  }
  const evidenceSnapshot = snapshotOf(evidenceRaw, deps.isProxy, RECEIPT_CARRY_MAX_PATHS + 1, 12_000);
  const laneSnapshot = snapshotOf(lanePathsRaw, deps.isProxy, RECEIPT_CARRY_MAX_PATHS + 1, 12_000);
  if (!evidenceSnapshot.ok || !laneSnapshot.ok) {
    return { ok: false, verdict: { carry: false, reason: 'invalid-input' } };
  }
  const evidence = recordOf(evidenceSnapshot.value);
  if (
    evidence === null || evidence.ok !== true ||
    evidence.newHeadParents === null || evidence.newHeadParents === undefined ||
    evidence.newHeadTreeSha === null || evidence.newHeadTreeSha === undefined
  ) {
    return unknown;
  }
  return {
    ok: true,
    link: {
      attemptId: `pr-${context.pr}`,
      reviewedHeadSha: request.reviewedHeadSha,
      newHeadSha: request.newHeadSha,
      newHeadParents: evidence.newHeadParents,
      secondParentOnBase: evidence.secondParentOnBase ?? null,
      mainRangeBaseSha: evidence.mainRangeBaseSha ?? null,
      automaticMergeTreeSha: evidence.automaticMergeTreeSha ?? null,
      newHeadTreeSha: evidence.newHeadTreeSha,
      prChangedPaths: evidence.prChangedPaths ?? null,
      laneChangedPaths: laneSnapshot.value,
      ci: context.ci,
      decidedAtIso: context.nowIso,
    },
  };
}

/**
 * `fleet-v2 conductor premerge carry`: returns 0 only for a carry. Reads one
 * pull request, one CI state and, per link (at most 3), two bounded git reads.
 */
export async function premergeCarryCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
  deps: PremergeCarryDeps = {},
): Promise<number> {
  const flags = readPremergeCarryFlags(argv, io);
  if (flags === null) {
    return 2;
  }
  if (options.stateDir === undefined) {
    io.stderr(
      `conductor premerge carry needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CARRY_USAGE}\n${CONDUCTOR_HELP}\n`,
    );
    return 2;
  }
  const emit = (verdict: Verdict): number => {
    io.stdout(`${JSON.stringify({ carry: verdict.carry, reason: verdict.reason })}\n`);
    return verdict.carry ? 0 : 1;
  };
  const isProxy: IsProxy = deps.isProxy ?? ((value) => types.isProxy(value));
  const repository = forgeRepositoryOf(runtime.installation);
  if (repository === undefined) {
    return emit({ carry: false, reason: 'unknown-evidence' });
  }
  const pull = await readOpenPullRequest(runtime, flags.pr, isProxy);
  if (!pull.ok) {
    return emit(pull.verdict);
  }
  const heads = [flags.reviewedHead, ...flags.chain, pull.headSha];
  if (heads.length - 1 > RECEIPT_CARRY_MAX_CHAIN_LINKS) {
    return emit({ carry: false, reason: 'chain-too-long' });
  }
  const gitDir = flags.gitDir ?? resolve(options.stateDir, 'mirrors', `${mergeQueueRepositoryDigest(repository)}.git`);
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const finalCi = await readFinalCi(runtime, flags.pr, pull.headSha, isProxy);
  const links: Record<string, unknown>[] = [];
  for (let index = 0; index + 1 < heads.length; index += 1) {
    const last = index + 2 === heads.length;
    const read = await readLink(
      { gitDir, reviewedHeadSha: heads[index] as string, newHeadSha: heads[index + 1] as string, baseBranch: pull.baseBranch },
      {
        readCarryEvidence: deps.readCarryEvidence ?? readGitDirEvidence,
        readReviewedHeadPaths: deps.readReviewedHeadPaths ?? readGitDirReviewedHeadPaths,
        isProxy,
      },
      // Only the final head's CI counts; an intermediate link never decides on it.
      { pr: flags.pr, nowIso, ci: last ? finalCi : 'passed' },
    );
    if (!read.ok) {
      return emit(read.verdict);
    }
    links.push(read.link);
  }
  const result = qualifyBaseMergeCarryChain({ links }, isProxy);
  return emit({ carry: result.carry, reason: result.reason });
}
