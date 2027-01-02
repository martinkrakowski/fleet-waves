/**
 * Gathers the facts of the merge rules for one queue entry and asks the rules that are switched on.
 * It reads only, decides nothing about the queue, keeps nothing and never throws. A reason is a fixed
 * word, never a path, a label or a text of the pull request.
 */

import { computeCallBudget } from '../../../domain/daemon-tick.js';
import {
  evaluateDescriptionPhrases,
  evaluateDocsChange,
  type DescriptionRuleResult,
} from '../../../domain/merge-rule-description.js';
import { evaluateMergeIdentity } from '../../../domain/merge-rule-identity.js';
import type { MergeQueueEntryRecord, MergeQueueRepositoryRef } from '../../../domain/merge-queue-records.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../../domain/plain-record-reads.js';
import {
  CHANGED_FILE_STATUSES,
  MAX_COMMIT_CHANGED_FILES,
  type ForgeReadPort,
} from '../../ports/out/ForgeReadPort.out-port.js';
import type { LandPullRequestMetaResult } from '../../ports/out/LandPullRequestMetaPort.out-port.js';
import type { MergeForgeActionPort } from '../../ports/out/MergeForgeActionPort.out-port.js';

export interface MergeRuleReads {
  readonly forge: Pick<
    ForgeReadPort,
    'readCommitChanges' | 'readPullRequestBody' | 'readRepositoryVisibility' | 'listDocumentedPackages'
  >;
  readonly pullRequestMeta: (
    repository: MergeQueueRepositoryRef, pullRequest: number, timeoutMs: number,
  ) => Promise<LandPullRequestMetaResult>;
  readonly branchHead: MergeForgeActionPort['readMergeBranchHead'];
  /** The phrases a public description must not hold; null when there is no usable list. */
  readonly phrases: () => Promise<readonly string[] | null>;
}

/** The rules of this file in their fixed order; `checks` is judged from the facts of the merge pass. */
export const MERGE_RULE_ORDER = ['identity', 'description', 'docs'] as const;
export type MergeFactRuleName = (typeof MERGE_RULE_ORDER)[number];

/** `hold`: all was read and the rule still cannot judge. `open`: a fact could not be read now. */
export type MergeRuleVerdict =
  | { readonly rule: MergeFactRuleName; readonly verdict: 'pass' }
  | { readonly rule: MergeFactRuleName; readonly verdict: 'refuse' | 'hold' | 'open'; readonly reason: string };

export interface MergeRulesInput {
  readonly entry: MergeQueueEntryRecord;
  readonly repository: MergeQueueRepositoryRef;
  readonly rules: readonly MergeFactRuleName[];
  readonly deadlineIso: string;
}

type Answer = { readonly verdict: 'pass' } | { readonly verdict: 'refuse' | 'hold' | 'open'; readonly reason: string };
type PlainRecord = Record<string, unknown>;

const CALL_TIMEOUT_MS = 30_000;
const MAX_LABELS = 64;
const MAX_PACKAGES = 5000;
const MAX_PHRASES = 1000;
const HEX_40 = /^[0-9a-f]{40}$/;
const PASS: Answer = { verdict: 'pass' };
const META_KEYS = ['labels', 'isDraft', 'headBranch', 'baseBranch', 'isForkPullRequest'] as const;
const CHANGED_FILE_KEYS = ['path', 'status', 'previousPath'] as const;

/** Ends the judgement of one rule; its message is the fixed reason. */
class RuleStop extends Error {
  constructor(readonly verdict: 'hold' | 'open', readonly reason: string) {
    super(reason);
  }
}

const unread = (): RuleStop => new RuleStop('open', 'fact-unread');

/** True when the snapshot's own keys are exactly the declared keys. */
function hasExactKeys(record: PlainRecord, keys: readonly string[]): boolean {
  return Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

/** The one reader of a port answer: a plain record with exactly the keys of a found answer, else the rule is open. */
function readAnswer(raw: unknown, ...foundKeys: string[]): PlainRecord {
  const record = snapshotPlainDataRecord(raw);
  if (record === null || record.outcome !== 'found' || !hasExactKeys(record, ['outcome', ...foundKeys])) {
    throw unread();
  }
  return record;
}

function readList<T>(raw: unknown, cap: number, read: (value: unknown) => T): readonly T[] {
  const list = readBoundedDenseArray(raw, cap);
  if (list === null) {
    throw unread();
  }
  return list.array.map(read);
}

function readText(value: unknown): string {
  if (typeof value !== 'string') {
    throw unread();
  }
  return value;
}

function readFlag(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw unread();
  }
  return value;
}

function readCommitId(value: unknown): string {
  const text = readText(value);
  if (!HEX_40.test(text)) {
    throw unread();
  }
  return text;
}

function readStatus(value: unknown): string {
  const status = CHANGED_FILE_STATUSES.find((known) => known === value);
  if (status === undefined) {
    throw unread();
  }
  return status;
}

function readRecord(raw: unknown, keys: readonly string[]): PlainRecord {
  const record = snapshotPlainDataRecord(raw);
  if (record === null || !hasExactKeys(record, keys)) {
    throw unread();
  }
  return record;
}

/** A well-formed relative repository path: no absolute prefix, empty or dot segment, backslash or NUL. */
function readRepoPath(value: unknown): string {
  const path = readText(value);
  if (
    path === '' ||
    path.includes('\0') ||
    path.includes('\\') ||
    path.startsWith('/') ||
    path.endsWith('/') ||
    path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw unread();
  }
  return path;
}

interface ChangedFile {
  readonly path: string;
  readonly status: string;
  readonly previousPath: string | null;
}

function readChangedFile(raw: unknown): ChangedFile {
  const { path, status, previousPath } = readRecord(raw, CHANGED_FILE_KEYS);
  return {
    path: readRepoPath(path),
    status: readStatus(status),
    previousPath: previousPath === null ? null : readRepoPath(previousPath),
  };
}

/** Everything was read, and the rule still gives no answer. */
function held(reason: string): Answer {
  return { verdict: 'hold', reason };
}

function ofDescriptionRule(result: DescriptionRuleResult): Answer {
  if (result.outcome === 'pass') {
    return PASS;
  }
  if (result.outcome === 'refuse') {
    return { verdict: 'refuse', reason: result.reason };
  }
  return result.reason === 'phrases-unusable' ? { verdict: 'open', reason: result.reason } : held(result.reason);
}

interface CommitChanges {
  readonly mergeBaseSha: string;
  readonly files: readonly ChangedFile[];
  readonly listMayBeCut: boolean;
}

/** The facts of one entry for one call, each read at most once and only when a rule asks. */
class RuleFacts {
  private readonly answers = new Map<string, Promise<unknown>>();

  constructor(
    private readonly reads: MergeRuleReads,
    private readonly input: MergeRulesInput,
    private readonly nowIso: () => string,
  ) {}

  get entry(): MergeQueueEntryRecord {
    return this.input.entry;
  }

  get baseBranch(): string {
    return this.input.entry.baseBranch ?? 'main';
  }

  private once<T>(name: string, read: () => Promise<T>): Promise<T> {
    const known = this.answers.get(name);
    if (known !== undefined) {
      return known as Promise<T>;
    }
    const answer = read();
    this.answers.set(name, answer);
    return answer;
  }

  /** One call to a port behind the budget of the pass; a missing method, a throw and a rejection are one. */
  private async ask(call: (timeoutMs: number) => Promise<unknown> | undefined): Promise<unknown> {
    const budget = computeCallBudget({
      nowIso: this.nowIso(), deadlineIso: this.input.deadlineIso, normalTimeoutMs: CALL_TIMEOUT_MS,
    });
    if (!budget.allowed) {
      throw new RuleStop('open', 'budget-spent');
    }
    try {
      return await call(budget.timeoutMs);
    } catch {
      throw unread();
    }
  }

  meta(): Promise<PlainRecord> {
    return this.once('meta', async () => {
      const raw = await this.ask((timeoutMs) =>
        this.reads.pullRequestMeta(this.input.repository, this.entry.pullRequest, timeoutMs));
      return readRecord(readAnswer(raw, 'meta').meta, META_KEYS);
    });
  }

  description(): Promise<string> {
    return this.once('description', async () => {
      const raw = await this.ask((timeoutMs) => this.reads.forge.readPullRequestBody?.({
        repository: this.input.repository, pullRequestNumber: this.entry.pullRequest, timeoutMs,
      }));
      return readText(readAnswer(raw, 'body').body);
    });
  }

  async visibility(): Promise<'public' | 'private'> {
    const raw = await this.ask((timeoutMs) =>
      this.reads.forge.readRepositoryVisibility?.({ repository: this.input.repository, timeoutMs }));
    const { visibility } = readAnswer(raw, 'visibility');
    if (visibility !== 'public' && visibility !== 'private') {
      throw unread();
    }
    return visibility;
  }

  async phrases(): Promise<readonly string[]> {
    const list = readBoundedDenseArray(await this.ask(() => this.reads.phrases()), MAX_PHRASES);
    if (list === null || !list.array.every((phrase) => typeof phrase === 'string')) {
      throw new RuleStop('open', 'phrases-unusable');
    }
    return list.array as readonly string[];
  }

  baseTip(): Promise<string> {
    return this.once('base-tip', async () => {
      const raw = await this.ask(() => this.reads.branchHead({
        repository: this.input.repository, branchName: this.baseBranch, deadlineIso: this.input.deadlineIso,
      }));
      return readCommitId(readAnswer(raw, 'headSha').headSha);
    });
  }

  changes(fromSha: string, toSha: string): Promise<CommitChanges> {
    return this.once(`changes ${fromSha} ${toSha}`, async () => {
      const raw = await this.ask((timeoutMs) =>
        this.reads.forge.readCommitChanges?.({ repository: this.input.repository, fromSha, toSha, timeoutMs }));
      const { mergeBaseSha, files, listMayBeCut } = readAnswer(raw, 'mergeBaseSha', 'files', 'listMayBeCut');
      return {
        mergeBaseSha: readCommitId(mergeBaseSha),
        files: readList(files, MAX_COMMIT_CHANGED_FILES, readChangedFile),
        listMayBeCut: readFlag(listMayBeCut),
      };
    });
  }

  async documentedPackages(atSha: string): Promise<ReadonlySet<string>> {
    const raw = await this.ask((timeoutMs) =>
      this.reads.forge.listDocumentedPackages?.({ repository: this.input.repository, atSha, timeoutMs }));
    return new Set(readList(readAnswer(raw, 'packages').packages, MAX_PACKAGES, readRepoPath));
  }
}

async function judgeIdentity(facts: RuleFacts): Promise<Answer> {
  const meta = await facts.meta();
  const result = evaluateMergeIdentity({
    entryTier: facts.entry.tier,
    entryBase: facts.baseBranch,
    labels: readList(meta.labels, MAX_LABELS, readText),
    draft: readFlag(meta.isDraft),
    fromFork: readFlag(meta.isForkPullRequest),
    baseBranch: readText(meta.baseBranch),
  });
  if (result.outcome === 'undecided') {
    throw unread();
  }
  return result.outcome === 'pass' ? PASS : { verdict: 'refuse', reason: result.reasons[0] ?? 'identity' };
}

async function judgeDescription(facts: RuleFacts): Promise<Answer> {
  const visibility = await facts.visibility();
  if (visibility === 'private') {
    return PASS;
  }
  const description = await facts.description();
  return ofDescriptionRule(evaluateDescriptionPhrases({ visibility, description, phrases: await facts.phrases() }));
}

async function judgeDocs(facts: RuleFacts): Promise<Answer> {
  const baseTip = await facts.baseTip();
  const own = await facts.changes(baseTip, facts.entry.headOid);
  // A comparison lists at most MAX_COMMIT_CHANGED_FILES: a list of that length may have left files out,
  // whatever the flag says. Never judge the docs from a part of the changes.
  if (own.listMayBeCut || own.files.length >= MAX_COMMIT_CHANGED_FILES) {
    return held('files-may-be-cut');
  }
  const changedPaths = own.files.flatMap(({ path, previousPath }) => (previousPath === null ? [path] : [path, previousPath]));
  const packagesWithDocs = await facts.documentedPackages(baseTip);
  return ofDescriptionRule(evaluateDocsChange({ changedPaths, packagesWithDocs, description: await facts.description() }));
}

const JUDGES: Readonly<Record<MergeFactRuleName, (facts: RuleFacts) => Promise<Answer>>> = {
  identity: judgeIdentity,
  description: judgeDescription,
  docs: judgeDocs,
};

export async function evaluateMergeRules(
  reads: MergeRuleReads, input: MergeRulesInput, nowIso: () => string,
): Promise<readonly MergeRuleVerdict[]> {
  const facts = new RuleFacts(reads, input, nowIso);
  const verdicts: MergeRuleVerdict[] = [];
  for (const rule of MERGE_RULE_ORDER) {
    if (!input.rules.includes(rule)) {
      continue;
    }
    try {
      verdicts.push({ rule, ...(await JUDGES[rule](facts)) });
    } catch (error) {
      const stop = error instanceof RuleStop ? error : unread();
      verdicts.push({ rule, verdict: stop.verdict, reason: stop.reason });
    }
  }
  return verdicts;
}
