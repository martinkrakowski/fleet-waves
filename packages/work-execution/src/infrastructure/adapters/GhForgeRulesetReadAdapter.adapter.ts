// Implemented for lane F223B-B5.
/**
 * GhForgeRulesetReadAdapter: at most two read-only `gh api` GET calls (active
 * branch rules, then classic branch protection) answering whether the base
 * branch requires up-to-date branches. Fails closed: anything not a clean read
 * is `'unknown'`; `false` needs both sources known not strict. Output carries
 * only closed codes, never forge text. Credentials stay in the host-bound
 * runGh delegate.
 */

import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';
import { isValidRepositorySegment } from './gh-repository-ref.js';
import type {
  ForgeRulesetReadPort,
  ForgeRulesetReadRequest,
  ForgeRulesetReadResult,
  ForgeRulesetUnknownReason,
} from '../../application/ports/out/ForgeRulesetReadPort.out-port.js';

export interface GhForgeRulesetReadAdapterOptions {
  readonly runGh?: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export const RULES_PAGE_SIZE = 100;
const MAX_STDOUT_BYTES = 1_048_576;
const BUDGET_MIN_REMAINING_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BRANCH_LENGTH = 200;
const BRANCH_FORBIDDEN = /[\s~^:?*[\\]/;

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeBranchName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_BRANCH_LENGTH &&
    !value.includes('..') &&
    !value.includes('//') &&
    !value.startsWith('-') &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.endsWith('.') &&
    !BRANCH_FORBIDDEN.test(value) &&
    !hasControlCharacter(value) &&
    !hasLoneSurrogate(value)
  );
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

type Fact = { readonly kind: 'strict' } | { readonly kind: 'not-strict' } | { readonly kind: 'unknown'; readonly reason: ForgeRulesetUnknownReason };

type CallOutcome =
  | { readonly kind: 'ran'; readonly gh: GhInvocationResult }
  | { readonly kind: 'unknown'; readonly reason: ForgeRulesetUnknownReason };

/** Active rules: any required_status_checks rule with strict true wins. */
function parseRules(stdout: string): Fact {
  let root: unknown;
  try {
    root = JSON.parse(stdout);
  } catch {
    return { kind: 'unknown', reason: 'rules-malformed' };
  }
  if (!Array.isArray(root)) return { kind: 'unknown', reason: 'rules-malformed' };
  let malformed = false;
  for (const rule of root as unknown[]) {
    if (!isRecord(rule) || typeof rule.type !== 'string') {
      malformed = true;
      continue;
    }
    if (rule.type !== 'required_status_checks') continue;
    const parameters = rule.parameters;
    const strict = isRecord(parameters) ? parameters.strict_required_status_checks_policy : undefined;
    if (strict === true) return { kind: 'strict' };
    if (strict !== false) malformed = true;
  }
  if (malformed) return { kind: 'unknown', reason: 'rules-malformed' };
  if (root.length >= RULES_PAGE_SIZE) return { kind: 'unknown', reason: 'rules-truncated' };
  return { kind: 'not-strict' };
}

/** Classic protection: 404 body must be exactly "Branch not protected". */
function parseProtection(gh: GhInvocationResult): Fact {
  let root: unknown;
  try {
    root = JSON.parse(gh.stdout);
  } catch {
    return { kind: 'unknown', reason: 'protection-malformed' };
  }
  if (!isRecord(root)) return { kind: 'unknown', reason: 'protection-malformed' };
  if (gh.exitCode !== 0) {
    if (root.message === 'Branch not protected' && root.status === '404') return { kind: 'not-strict' };
    return { kind: 'unknown', reason: 'protection-unreadable' };
  }
  const checks = root.required_status_checks;
  if (checks === undefined || checks === null) {
    return typeof root.url === 'string'
      ? { kind: 'not-strict' }
      : { kind: 'unknown', reason: 'protection-malformed' };
  }
  if (!isRecord(checks)) return { kind: 'unknown', reason: 'protection-malformed' };
  if (checks.strict === true) return { kind: 'strict' };
  if (checks.strict === false) return { kind: 'not-strict' };
  return { kind: 'unknown', reason: 'protection-malformed' };
}

type GhRace =
  | { readonly kind: 'ok'; readonly gh: unknown }
  | { readonly kind: 'timed-out' }
  | { readonly kind: 'failed' };

async function raceGh(
  runGh: NonNullable<GhForgeRulesetReadAdapterOptions['runGh']>,
  args: readonly string[],
  timeoutMs: number,
): Promise<GhRace> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<GhRace>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timed-out' }), timeoutMs);
  });
  const call = Promise.resolve()
    .then(() => runGh(args, timeoutMs))
    .then(
      (gh): GhRace => ({ kind: 'ok', gh }),
      (): GhRace => ({ kind: 'failed' }),
    );
  try {
    return await Promise.race([call, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

export class GhForgeRulesetReadAdapter implements ForgeRulesetReadPort {
  private readonly runGh?: GhForgeRulesetReadAdapterOptions['runGh'];
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(options: GhForgeRulesetReadAdapterOptions = {}) {
    this.runGh = options.runGh;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  isConfigured(): boolean {
    return this.runGh !== undefined;
  }

  private async call(
    args: readonly string[],
    deadlineMs: number,
    unreadable: ForgeRulesetUnknownReason,
  ): Promise<CallOutcome> {
    const runGh = this.runGh;
    if (runGh === undefined) return { kind: 'unknown', reason: unreadable };
    const remaining = deadlineMs - this.now();
    if (remaining < BUDGET_MIN_REMAINING_MS) return { kind: 'unknown', reason: 'budget-exhausted' };
    const raced = await raceGh(runGh, args, Math.min(this.timeoutMs, remaining));
    if (raced.kind === 'timed-out') return { kind: 'unknown', reason: 'forge-timeout' };
    if (raced.kind === 'failed') return { kind: 'unknown', reason: unreadable };
    const gh = raced.gh;
    if (
      !isRecord(gh) ||
      typeof gh.exitCode !== 'number' ||
      typeof gh.stdout !== 'string' ||
      gh.stdout.trim() === '' ||
      Buffer.byteLength(gh.stdout, 'utf8') > MAX_STDOUT_BYTES
    ) {
      return { kind: 'unknown', reason: unreadable };
    }
    return { kind: 'ran', gh: { exitCode: gh.exitCode, stdout: gh.stdout, stderr: '' } };
  }

  async readBranchUpToDateRequired(request: ForgeRulesetReadRequest): Promise<ForgeRulesetReadResult> {
    try {
      if (this.runGh === undefined) return { status: 'refused', reason: 'not-configured' };
      if (!isRecord(request)) return { status: 'refused', reason: 'invalid-request' };
      const repository: unknown = request.repository;
      const baseBranch: unknown = request.baseBranch;
      const deadlineIso: unknown = request.deadlineIso;
      if (!isRecord(repository)) return { status: 'refused', reason: 'invalid-request' };
      const owner: unknown = repository.owner;
      const repo: unknown = repository.repo;
      if (!isValidRepositorySegment(owner) || !isValidRepositorySegment(repo) || !isSafeBranchName(baseBranch)) {
        return { status: 'refused', reason: 'invalid-request' };
      }
      if (typeof deadlineIso !== 'string') return { status: 'refused', reason: 'invalid-deadline' };
      const deadlineMs = Date.parse(deadlineIso);
      if (!Number.isFinite(deadlineMs)) return { status: 'refused', reason: 'invalid-deadline' };
      if (deadlineMs - this.now() < BUDGET_MIN_REMAINING_MS) return { status: 'refused', reason: 'budget-exhausted' };

      const branch = baseBranch.split('/').map(encodeURIComponent).join('/');
      const base = `repos/${owner}/${repo}`;

      const rulesCall = await this.call(
        ['api', `${base}/rules/branches/${branch}?per_page=${RULES_PAGE_SIZE}`],
        deadlineMs,
        'rules-unreadable',
      );
      let rules: Fact;
      if (rulesCall.kind === 'unknown') rules = rulesCall;
      else rules = rulesCall.gh.exitCode !== 0 ? { kind: 'unknown', reason: 'rules-unreadable' } : parseRules(rulesCall.gh.stdout);
      if (rules.kind === 'strict') return { status: 'read', branchUpToDateRequired: true };

      const protCall = await this.call(['api', `${base}/branches/${branch}/protection`], deadlineMs, 'protection-unreadable');
      const prot: Fact = protCall.kind === 'unknown' ? protCall : parseProtection(protCall.gh);
      if (prot.kind === 'strict') return { status: 'read', branchUpToDateRequired: true };
      if (rules.kind === 'not-strict' && prot.kind === 'not-strict') {
        return { status: 'read', branchUpToDateRequired: false };
      }
      const reason = rules.kind === 'unknown' ? rules.reason : prot.kind === 'unknown' ? prot.reason : 'rules-malformed';
      return { status: 'read', branchUpToDateRequired: 'unknown', reason };
    } catch {
      return { status: 'read', branchUpToDateRequired: 'unknown', reason: 'rules-unreadable' };
    }
  }
}
