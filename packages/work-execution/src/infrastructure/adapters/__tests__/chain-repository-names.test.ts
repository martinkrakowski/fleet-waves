/**
 * A chain record's file name is a hash of `owner/repo/chain`, so a chain
 * recorded under the earlier name of the repository was not found under the
 * current one. These tests pin the two-name lookup of the chain store: a chain
 * is read and updated under either name, a new chain keeps the name it was
 * given, two files for one chain are refused, and a look-alike name finds
 * nothing.
 */

import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReviewChainUseCase } from '../../../application/use-cases/ReviewChainUseCase.use-case.js';
import { StartChainUseCase } from '../../../application/use-cases/StartChainUseCase.use-case.js';
import { createChainRecord } from '../../../domain/chain-records.js';
import type { ChainRecord, ChainRepositoryRef } from '../../../domain/chain-records.js';
import { ChainRepositoryAdapter } from '../ChainRepositoryAdapter.adapter.js';

/** The earlier name of this repository, and its current one. */
const EARLIER: ChainRepositoryRef = { owner: 'martinkrakowski', repo: 'fleet-v2' };
const CURRENT: ChainRepositoryRef = { owner: 'martinkrakowski', repo: 'fleet-waves' };
const SHA = '0123456789abcdef0123456789abcdef01234567';
const TIP = 'fedcba9876543210fedcba9876543210fedcba98';
const NOW = '2026-11-05T10:00:00.000Z';
const CHAIN = 'example';
const ACTION_KEY = 'chain-start-1';
const REVIEWER = 'provider/grok-4.7';
const IMPLEMENTER = 'provider/glm-5.3';
const KEY = `chain-review/${CHAIN}@${TIP.slice(0, 12)}`;
const REQUEST_ID = `chain-review:${CHAIN}:${TIP.slice(0, 12)}`;

function deadline(ms = 60_000): string {
  return new Date(Date.now() + ms).toISOString();
}

describe('chain records under either name of the repository', () => {
  let stateDir: string;
  let adapter: ChainRepositoryAdapter;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-chain-names-'));
    adapter = new ChainRepositoryAdapter({ stateDir });
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  /** The file a chain of one name is stored in. */
  function fileOf(repository: ChainRepositoryRef, chainName = CHAIN): string {
    const key = createHash('sha256').update(`${repository.owner}/${repository.repo}/${chainName}`).digest('hex');
    return path.join(stateDir, 'chains', `${key}.json`);
  }

  function recordOf(
    chainName = CHAIN,
    actionKey = ACTION_KEY,
    repository: ChainRepositoryRef = CURRENT,
  ): ChainRecord {
    const created = createChainRecord({
      repository,
      chainName,
      expectedHeadSha: SHA,
      actionKey,
      createdAtIso: NOW,
    });
    if (!created.ok) throw new Error('setup');
    return created.record;
  }

  /** The bytes the store itself writes for one record. */
  async function writeRecordFile(repository: ChainRepositoryRef, record: ChainRecord): Promise<string> {
    await fs.mkdir(path.join(stateDir, 'chains'), { recursive: true });
    const target = fileOf(repository, record.chainName);
    await fs.writeFile(target, `${JSON.stringify(record, null, 2)}\n`);
    return target;
  }

  function readCmd(repository: ChainRepositoryRef, chainName = CHAIN) {
    return { repository, chainName, deadlineIso: deadline() };
  }

  function outcomeCmd(repository: ChainRepositoryRef, actionKey = ACTION_KEY) {
    return {
      repository,
      chainName: CHAIN,
      actionKey,
      expectedRevision: 1,
      state: 'started',
      reason: null,
      deadlineIso: deadline(),
    } as never;
  }

  function pinCmd(repository: ChainRepositoryRef) {
    return {
      repository,
      chainName: CHAIN,
      expectedRevision: 2,
      pin: {
        headSha: TIP,
        requestId: REQUEST_ID,
        key: KEY,
        pinnedAtIso: NOW,
      },
      deadlineIso: deadline(),
    } as never;
  }

  function refreshIntentCmd(repository: ChainRepositoryRef) {
    return {
      repository,
      chainName: CHAIN,
      key: `chain-refresh/${CHAIN}@${SHA.slice(0, 12)}`,
      mainSha: SHA,
      expectedRevision: 2,
      atIso: NOW,
      deadlineIso: deadline(),
    } as never;
  }

  function refreshOutcomeCmd(repository: ChainRepositoryRef) {
    return {
      repository,
      chainName: CHAIN,
      key: `chain-refresh/${CHAIN}@${SHA.slice(0, 12)}`,
      expectedRevision: 3,
      outcome: 'merged',
      atIso: NOW,
      deadlineIso: deadline(),
    } as never;
  }

  function sweptCmd(repository: ChainRepositoryRef) {
    return {
      repository,
      chainName: CHAIN,
      expectedRevision: 4,
      sweptAtIso: NOW,
      deadlineIso: deadline(),
    } as never;
  }

  /** The names of the listed records, so the order of the scan never decides the answer. */
  function listedNames(result: { readonly status: string; readonly records?: readonly ChainRecord[] }): string[] {
    return (result.records ?? []).map((record) => `${record.repository.repo}/${record.chainName}`).sort();
  }

  it('a chain stored under the earlier name is read and updated under the current one', async () => {
    const record = recordOf(CHAIN, ACTION_KEY, EARLIER);
    expect(await adapter.recordChainIntent({ record, deadlineIso: deadline() })).toEqual({ outcome: 'recorded' });
    expect(existsSync(fileOf(EARLIER))).toBe(true);

    const read = await adapter.readChain(readCmd(CURRENT));
    expect(read).toEqual({ status: 'ok', record });
    expect(read.status === 'ok' && read.record.repository).toEqual(EARLIER);

    expect(await adapter.recordChainOutcome(outcomeCmd(CURRENT))).toEqual({ outcome: 'recorded' });

    // the update went back to the file the record was read from
    const stored = JSON.parse(await fs.readFile(fileOf(EARLIER), 'utf8')) as ChainRecord;
    expect(stored).toMatchObject({ state: 'started', revision: 2, repository: EARLIER });
    expect(existsSync(fileOf(CURRENT))).toBe(false);
  });

  it('an active chain under one name blocks a second intent under the other', async () => {
    expect(await adapter.recordChainIntent({ record: recordOf(CHAIN, ACTION_KEY, EARLIER), deadlineIso: deadline() })).toEqual({
      outcome: 'recorded',
    });
    expect(await adapter.recordChainOutcome(outcomeCmd(EARLIER))).toEqual({ outcome: 'recorded' });

    const second = recordOf(CHAIN, 'chain-start-2', CURRENT);
    expect(await adapter.recordChainIntent({ record: second, deadlineIso: deadline() })).toEqual({
      outcome: 'refused',
      reason: 'chain-exists',
    });

    // the first record stands and nothing was written under the current name
    expect(existsSync(fileOf(CURRENT))).toBe(false);
    const stored = JSON.parse(await fs.readFile(fileOf(EARLIER), 'utf8')) as ChainRecord;
    expect(stored).toMatchObject({ state: 'started', revision: 2, actionKey: ACTION_KEY });
  });

  it('listing under either name returns both', async () => {
    // one chain under the earlier name, one under the current name
    await adapter.recordChainIntent({ record: recordOf('alpha', 'k-alpha', EARLIER), deadlineIso: deadline() });
    await adapter.recordChainIntent({ record: recordOf('beta', 'k-beta', CURRENT), deadlineIso: deadline() });

    const underEarlier = await adapter.listChains({ repository: EARLIER, deadlineIso: deadline() });
    const underCurrent = await adapter.listChains({ repository: CURRENT, deadlineIso: deadline() });
    expect(underEarlier.status).toBe('ok');
    expect(underCurrent.status).toBe('ok');
    expect(listedNames(underEarlier)).toEqual(['fleet-v2/alpha', 'fleet-waves/beta']);
    expect(listedNames(underCurrent)).toEqual(['fleet-v2/alpha', 'fleet-waves/beta']);

    // a chain with two files is listed as both records
    await writeRecordFile(CURRENT, recordOf('alpha', 'k-alpha', CURRENT));
    const withTwoFiles = await adapter.listChains({ repository: EARLIER, deadlineIso: deadline() });
    expect(listedNames(withTwoFiles)).toEqual(['fleet-v2/alpha', 'fleet-waves/alpha', 'fleet-waves/beta']);

    // the memory store answers the same way
    const memory = new ChainRepositoryAdapter();
    await memory.recordChainIntent({ record: recordOf('alpha', 'k-alpha', EARLIER), deadlineIso: deadline() });
    await memory.recordChainIntent({ record: recordOf('beta', 'k-beta', CURRENT), deadlineIso: deadline() });
    expect(listedNames(await memory.listChains({ repository: EARLIER, deadlineIso: deadline() }))).toEqual([
      'fleet-v2/alpha',
      'fleet-waves/beta',
    ]);
    expect(listedNames(await memory.listChains({ repository: CURRENT, deadlineIso: deadline() }))).toEqual([
      'fleet-v2/alpha',
      'fleet-waves/beta',
    ]);
  });

  it('a new chain keeps the given name in its file name', async () => {
    expect(await adapter.recordChainIntent({ record: recordOf(CHAIN, ACTION_KEY, CURRENT), deadlineIso: deadline() })).toEqual({
      outcome: 'recorded',
    });
    expect(existsSync(fileOf(CURRENT))).toBe(true);
    expect(existsSync(fileOf(EARLIER))).toBe(false);
    const stored = JSON.parse(await fs.readFile(fileOf(CURRENT), 'utf8')) as ChainRecord;
    expect(stored.repository).toEqual(CURRENT);
  });

  it('two files for one chain are refused', async () => {
    const earlierFile = await writeRecordFile(EARLIER, recordOf(CHAIN, 'k-earlier', EARLIER));
    const currentFile = await writeRecordFile(CURRENT, recordOf(CHAIN, 'k-current', CURRENT));
    const earlierBytes = await fs.readFile(earlierFile, 'utf8');
    const currentBytes = await fs.readFile(currentFile, 'utf8');

    // a read refuses: two files hold one chain
    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'identity-mismatch' });
    expect(await adapter.readChain(readCmd(EARLIER))).toEqual({ status: 'unreadable', reason: 'identity-mismatch' });

    // every write refuses with the refusal an unreadable record gives today
    expect(await adapter.recordChainIntent({ record: recordOf(CHAIN, 'k-new', CURRENT), deadlineIso: deadline() })).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(await adapter.recordChainOutcome(outcomeCmd(CURRENT))).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(await adapter.recordChainReviewPin(pinCmd(CURRENT))).toEqual({
      outcome: 'refused',
      reason: 'chain-unreadable',
    });
    expect(await adapter.recordChainRefreshIntent(refreshIntentCmd(CURRENT))).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(await adapter.recordChainRefreshOutcome(refreshOutcomeCmd(CURRENT))).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(await adapter.recordChainSwept(sweptCmd(CURRENT))).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });

    // nothing was written, merged or renamed
    expect(await fs.readFile(earlierFile, 'utf8')).toBe(earlierBytes);
    expect(await fs.readFile(currentFile, 'utf8')).toBe(currentBytes);
    expect((await fs.readdir(path.join(stateDir, 'chains'))).sort()).toEqual(
      [path.basename(earlierFile), path.basename(currentFile)].sort(),
    );
  });

  it('a record of another repository is still refused', async () => {
    const other: ChainRepositoryRef = { owner: 'other', repo: 'app' };
    await writeRecordFile(CURRENT, recordOf(CHAIN, ACTION_KEY, other));

    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'identity-mismatch' });
    expect(await adapter.recordChainOutcome(outcomeCmd(CURRENT))).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(await fs.readdir(path.join(stateDir, 'chains'))).toEqual([path.basename(fileOf(CURRENT))]);
  });

  it('a look-alike name finds no chain', async () => {
    const other: ChainRepositoryRef = { owner: 'other', repo: 'fleet-waves' };
    expect(await adapter.recordChainIntent({ record: recordOf(CHAIN, ACTION_KEY, other), deadlineIso: deadline() })).toEqual({
      outcome: 'recorded',
    });

    const lookAlike: ChainRepositoryRef = { owner: 'other', repo: 'fleet-v2' };
    expect(await adapter.readChain(readCmd(lookAlike))).toEqual({ status: 'not-found' });
    expect(await adapter.listChains({ repository: lookAlike, deadlineIso: deadline() })).toEqual({
      status: 'ok',
      records: [],
    });
  });

  it('starting a chain recorded under the earlier name answers its record', async () => {
    expect(await adapter.recordChainIntent({ record: recordOf(CHAIN, ACTION_KEY, EARLIER), deadlineIso: deadline() })).toEqual({
      outcome: 'recorded',
    });
    expect(await adapter.recordChainOutcome(outcomeCmd(EARLIER))).toEqual({ outcome: 'recorded' });

    const useCase = new StartChainUseCase({
      chains: adapter,
      forge: {
        isConfigured: () => true,
        async performMergeForgeAction() {
          throw new Error('the chain was started already');
        },
        async readMergeBranchHead() {
          throw new Error('the chain was started already');
        },
      },
      isProxy: types.isProxy,
    });

    const decision = await useCase.startChain({
      repository: CURRENT,
      chainName: CHAIN,
      expectedHeadSha: SHA,
      actionKey: ACTION_KEY,
      nowIso: NOW,
      deadlineIso: deadline(),
    });
    expect(decision.outcome).toBe('started');
    expect(decision.record).toMatchObject({ state: 'started', revision: 2, repository: EARLIER });
  });

  it('a chain review finds the record under the earlier name', async () => {
    expect(await adapter.recordChainIntent({ record: recordOf(CHAIN, ACTION_KEY, EARLIER), deadlineIso: deadline() })).toEqual({
      outcome: 'recorded',
    });
    expect(await adapter.recordChainOutcome(outcomeCmd(EARLIER))).toEqual({ outcome: 'recorded' });

    const useCase = new ReviewChainUseCase({
      chains: adapter,
      forge: {
        isConfigured: () => true,
        async readPullRequest() {
          throw new Error('not used');
        },
        async listOpenPullRequestsByBase() {
          return { outcome: 'listed', pullRequests: [] };
        },
      },
      branches: {
        async readMergeBranchHead() {
          return { outcome: 'found', headSha: TIP };
        },
      },
      reviews: {
        async requestReview() {
          return {
            outcome: 'receipt',
            receipt: {
              receiptId: 'rr-chain-1',
              requestId: REQUEST_ID,
              kind: 'pre-merge',
              reviewerModel: REVIEWER,
              candidateHeadSha: TIP,
              verdict: 'passed',
              findings: [],
            },
          };
        },
        async findReviewReceipt() {
          throw new Error('not used');
        },
        async findLatestReceiptOfKind() {
          throw new Error('not used');
        },
      },
      receipts: {
        async readReceiptsForHead() {
          throw new Error('not used');
        },
      },
      laneRuns: {
        async list() {
          return [
            {
              runId: 'run-1',
              workOrderId: 'wo-1',
              prNumber: 11,
              attemptIds: ['attempt-1'],
              baseBranch: `chain/${CHAIN}`,
            },
          ] as never;
        },
      },
      attempts: {
        async findAttemptById() {
          return {
            id: 'attempt-1',
            workOrderId: 'wo-1',
            seatSelection: {
              role: 'implement',
              seatIndex: 0,
              seatId: 'seat-1',
              model: IMPLEMENTER,
              tool: null,
              variant: null,
              agent: null,
            },
            completionReceipt: {
              attemptId: 'attempt-1',
              sessionId: 'session-1',
              endedAtIso: NOW,
              authoritative: true,
              exitStatus: 0,
              stoppedByRequest: false,
            },
            artifacts: { headCommit: TIP, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' },
          } as never;
        },
      },
      mergeQueue: {
        async listMergeEntries() {
          return [{ entryId: 'entry-1', pullRequest: 11, state: 'merged' }] as never;
        },
      },
    });

    const result = await useCase.startChainReview({
      projectId: 'project-1',
      repository: CURRENT,
      chainName: CHAIN,
      chainHeadSha: TIP,
      policyRevision: 'policy-1',
      reviewerModel: REVIEWER,
      nowIso: NOW,
      deadlineIso: deadline(),
    });
    expect(result).toEqual({
      outcome: 'started',
      requestId: REQUEST_ID,
      key: KEY,
      headSha: TIP,
      reviewerModel: REVIEWER,
    });

    // the pin went onto the record stored under the earlier name
    const stored = JSON.parse(await fs.readFile(fileOf(EARLIER), 'utf8')) as ChainRecord;
    expect(stored).toMatchObject({ revision: 3, repository: EARLIER });
    expect(stored.reviewPin).toMatchObject({ headSha: TIP, key: KEY });
  });

  it('a chain stored under another letter case is read, updated and listed under the lowercase name', async () => {
    const mixed: ChainRepositoryRef = { owner: 'MartinKrakowski', repo: 'Fleet-V2' };
    const record = recordOf(CHAIN, ACTION_KEY, mixed);
    expect(await adapter.recordChainIntent({ record, deadlineIso: deadline() })).toEqual({ outcome: 'recorded' });
    expect(existsSync(fileOf(mixed))).toBe(true);

    // lowercase lookups of either spelling find the stored record
    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'ok', record });
    expect(await adapter.readChain(readCmd(EARLIER))).toEqual({ status: 'ok', record });
    expect(listedNames(await adapter.listChains({ repository: CURRENT, deadlineIso: deadline() }))).toEqual([
      'Fleet-V2/example',
    ]);

    // an update goes back to the mixed-case file and nothing is written under the lowercase name
    expect(await adapter.recordChainOutcome(outcomeCmd(CURRENT))).toEqual({ outcome: 'recorded' });
    const stored = JSON.parse(await fs.readFile(fileOf(mixed), 'utf8')) as ChainRecord;
    expect(stored).toMatchObject({ state: 'started', revision: 2, repository: mixed });
    expect(existsSync(fileOf(CURRENT))).toBe(false);

    // a second intent under the lowercase name is blocked by the existing chain
    expect(await adapter.recordChainIntent({ record: recordOf(CHAIN, 'chain-start-2', CURRENT), deadlineIso: deadline() })).toEqual({
      outcome: 'refused',
      reason: 'chain-exists',
    });
  });

  it('a record filed under another identity is not listed as a readable chain', async () => {
    // the record of chain alpha sits in the file of chain beta: it names the
    // repository of the listing, but not the chain its file name carries
    const wrongFile = fileOf(CURRENT, 'beta');
    await fs.mkdir(path.dirname(wrongFile), { recursive: true });
    await fs.writeFile(wrongFile, `${JSON.stringify(recordOf('alpha', ACTION_KEY, CURRENT), null, 2)}\n`);

    // the listing refuses rather than name a chain a read cannot read
    expect(await adapter.listChains({ repository: CURRENT, deadlineIso: deadline() })).toEqual({
      status: 'unreadable',
      reason: 'identity-mismatch',
    });
    // and the read of that chain refuses with the same reason
    expect(await adapter.readChain(readCmd(CURRENT, 'alpha'))).toEqual({
      status: 'unreadable',
      reason: 'identity-mismatch',
    });

    // the same record in the file of its own chain is listed and read
    await fs.rm(wrongFile);
    await writeRecordFile(CURRENT, recordOf('alpha', ACTION_KEY, CURRENT));
    expect(listedNames(await adapter.listChains({ repository: CURRENT, deadlineIso: deadline() }))).toEqual([
      'fleet-waves/alpha',
    ]);
    expect((await adapter.readChain(readCmd(CURRENT, 'alpha'))).status).toBe('ok');
  });

  it('a corrupt record under another spelling refuses the lookup instead of reporting no chain', async () => {
    // the file of another spelling of this chain holds a record the store cannot read
    const mixed: ChainRepositoryRef = { owner: 'MartinKrakowski', repo: 'Fleet-V2' };
    const target = fileOf(mixed);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, '{"torn":');

    // the lowercase lookup refuses: the chain may be in that file
    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'not-valid-json' });
    // and the intent under the lowercase name writes no second record
    expect(await adapter.recordChainIntent({ record: recordOf(CHAIN, ACTION_KEY, CURRENT), deadlineIso: deadline() })).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(existsSync(fileOf(CURRENT))).toBe(false);
    expect(await fs.readFile(target, 'utf8')).toBe('{"torn":');
  });

  it('a malformed record under another spelling refuses the lookup instead of reporting no chain', async () => {
    // the file of another spelling of this chain holds a record of an unknown shape
    const mixed: ChainRepositoryRef = { owner: 'MartinKrakowski', repo: 'Fleet-V2' };
    const target = fileOf(mixed);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify({ ...recordOf(CHAIN, ACTION_KEY, mixed), unknownKey: 'x' }));

    // the lowercase lookup refuses: the chain may be in that file
    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'malformed' });
    // and the intent under the lowercase name writes no second record
    expect(await adapter.recordChainIntent({ record: recordOf(CHAIN, ACTION_KEY, CURRENT), deadlineIso: deadline() })).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(existsSync(fileOf(CURRENT))).toBe(false);
    expect(await fs.readFile(target, 'utf8')).toBe(
      JSON.stringify({ ...recordOf(CHAIN, ACTION_KEY, mixed), unknownKey: 'x' }),
    );
  });

  /** What the folder holds: every name, and the bytes of each regular file. */
  async function folderContent(): Promise<Record<string, string>> {
    const dir = path.join(stateDir, 'chains');
    const content: Record<string, string> = {};
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      content[entry.name] = entry.isFile() ? await fs.readFile(path.join(dir, entry.name), 'utf8') : 'not a file';
    }
    return content;
  }

  const MIXED: ChainRepositoryRef = { owner: 'MartinKrakowski', repo: 'Fleet-V2' };
  const ANOTHER: ChainRepositoryRef = { owner: 'other', repo: 'app' };
  const asText = (record: ChainRecord): string => `${JSON.stringify(record, null, 2)}\n`;
  const hex = (digit: string): string => digit.repeat(64);

  it.each([
    ['a torn record under a name that is no hash', 'renamed.json', '{"torn":', 'identity-mismatch'],
    ['this chain in another letter case under a name that is no hash', 'renamed.json', asText(recordOf(CHAIN, 'k', MIXED)), 'identity-mismatch'],
    ['another chain under a name that is no hash', 'renamed.json', asText(recordOf('beta', 'k', ANOTHER)), 'identity-mismatch'],
    ['a hash name in capital letters', `${hex('A')}.json`, '{"torn":', 'identity-mismatch'],
    ['a hash name with a capital extension', `${hex('a')}.JSON`, '{"torn":', 'identity-mismatch'],
    ['a hash name without an extension', hex('a'), '{"torn":', 'identity-mismatch'],
    ['a copy of a record file', `${hex('a')}.json.bak`, '{"torn":', 'identity-mismatch'],
    ['a temp name the store does not give', 'notes.tmp', '{"torn":', 'identity-mismatch'],
    ['a lock name the store does not give', '.other.lock', '', 'identity-mismatch'],
    ['this chain in another letter case under the hash of something else', `${hex('a')}.json`, asText(recordOf(CHAIN, 'k', MIXED)), 'identity-mismatch'],
    ['another chain under the hash of something else', `${hex('a')}.json`, asText(recordOf('beta', 'k', ANOTHER)), 'identity-mismatch'],
    ['an empty file under a hash name', `${hex('a')}.json`, '', 'not-valid-json'],
  ])('%s refuses a chain that is not found, its first intent and the listing', async (_what, name, body, reason) => {
    await writeRecordFile(ANOTHER, recordOf('readable', 'k', ANOTHER));
    await fs.writeFile(path.join(stateDir, 'chains', name), body);
    const before = await folderContent();

    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason });
    expect(await adapter.recordChainIntent({ record: recordOf(), deadlineIso: deadline() })).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(await adapter.recordChainOutcome(outcomeCmd(CURRENT))).toEqual({ outcome: 'refused', reason: 'record-unreadable' });
    expect(await adapter.listChains({ repository: CURRENT, deadlineIso: deadline() })).toEqual({ status: 'unreadable', reason });
    expect(await folderContent()).toEqual(before);
  });

  it('a link or a directory under a hash name refuses a chain that is not found', async () => {
    const entry = path.join(stateDir, 'chains', `${hex('a')}.json`);
    await fs.mkdir(path.dirname(entry), { recursive: true });

    await fs.symlink(path.join(stateDir, 'nowhere'), entry);
    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'symlink-refused' });
    await fs.rm(entry);

    await fs.mkdir(entry);
    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'not-a-regular-file' });
    expect((await adapter.recordChainIntent({ record: recordOf(), deadlineIso: deadline() })).outcome).toBe('refused');
    expect(existsSync(fileOf(CURRENT))).toBe(false);
  });

  it('a record that vanishes while the folder is scanned refuses a chain that is not found', async () => {
    const other = await writeRecordFile(ANOTHER, recordOf('beta', 'k', ANOTHER));
    const realOpen = fs.open;
    const open = vi.spyOn(fs, 'open').mockImplementation(async (target, ...rest) => {
      if (String(target).endsWith(path.basename(other))) await fs.rm(other, { force: true });
      return realOpen(target, ...rest);
    });
    try {
      expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'store-unavailable' });
    } finally {
      open.mockRestore();
    }
    expect(existsSync(other)).toBe(false);
  });

  it('two records of one chain that differ only in letter case are refused under a third spelling', async () => {
    await writeRecordFile(MIXED, recordOf(CHAIN, 'k-1', MIXED));
    const upper: ChainRepositoryRef = { owner: 'MARTINKRAKOWSKI', repo: 'FLEET-WAVES' };
    await writeRecordFile(upper, recordOf(CHAIN, 'k-2', upper));

    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'identity-mismatch' });
    expect(await adapter.recordChainIntent({ record: recordOf(), deadlineIso: deadline() })).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(existsSync(fileOf(CURRENT))).toBe(false);
  });

  it('the store lock, temp files of the store and records of other chains do not refuse a chain that is not found', async () => {
    await writeRecordFile(ANOTHER, recordOf(CHAIN, 'k', ANOTHER));
    await writeRecordFile(CURRENT, recordOf('beta', 'k', CURRENT));
    const dir = path.join(stateDir, 'chains');
    const lock = path.join(dir, '.store.lock');
    const temp = path.join(dir, `${hex('a')}.99999-deadbeef0123.tmp`);
    await fs.writeFile(lock, '');
    await fs.writeFile(temp, '{"half":');

    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'not-found' });
    const reader = new ChainRepositoryAdapter({ stateDir, readOnly: true });
    expect(listedNames(await reader.listChains({ repository: CURRENT, deadlineIso: deadline() }))).toEqual(['fleet-waves/beta']);

    // once the other writer has gone, a first intent is recorded; the scan runs while this store holds its own lock
    await fs.rm(lock);
    expect(await adapter.recordChainIntent({ record: recordOf(), deadlineIso: deadline() })).toEqual({ outcome: 'recorded' });
    expect((await adapter.readChain(readCmd(CURRENT))).status).toBe('ok');
  });

  it('a chain found under its key is read and repeated without a scan of the folder', async () => {
    await writeRecordFile(CURRENT, recordOf());
    const scan = vi.spyOn(fs, 'opendir');
    try {
      expect((await adapter.readChain(readCmd(CURRENT))).status).toBe('ok');
      expect((await adapter.readChain(readCmd(EARLIER))).status).toBe('ok');
      expect(await adapter.recordChainIntent({ record: recordOf(), deadlineIso: deadline() })).toEqual({
        outcome: 'already-recorded',
      });
      expect(scan).not.toHaveBeenCalled();
      // the counter does see the scan a missing chain needs
      expect(await adapter.readChain(readCmd(CURRENT, 'missing'))).toEqual({ status: 'not-found' });
      expect(scan).toHaveBeenCalledTimes(1);
    } finally {
      scan.mockRestore();
    }
  });

  it('a start never follows a lookup that an unprovable entry refused', async () => {
    await fs.mkdir(path.join(stateDir, 'chains'), { recursive: true });
    await fs.writeFile(path.join(stateDir, 'chains', 'renamed.json'), asText(recordOf(CHAIN, ACTION_KEY, MIXED)));
    const before = await folderContent();
    const forgeCalls: string[] = [];
    const useCase = new StartChainUseCase({
      chains: adapter,
      forge: {
        isConfigured: () => true,
        async performMergeForgeAction() {
          forgeCalls.push('action');
          throw new Error('not expected');
        },
        async readMergeBranchHead() {
          forgeCalls.push('head');
          throw new Error('not expected');
        },
      },
      isProxy: types.isProxy,
    });

    const decision = await useCase.startChain({
      repository: CURRENT,
      chainName: CHAIN,
      expectedHeadSha: SHA,
      actionKey: ACTION_KEY,
      nowIso: NOW,
      deadlineIso: deadline(),
    });
    expect(decision.outcome).not.toBe('started');
    expect(forgeCalls).toEqual([]);
    expect(await folderContent()).toEqual(before);
  });

  it('refuses stored records carrying reserved keys as unreadable', async () => {
    await adapter.recordChainIntent({ record: recordOf(CHAIN, ACTION_KEY, CURRENT), deadlineIso: deadline() });
    const target = fileOf(CURRENT);
    expect((await adapter.readChain(readCmd(CURRENT))).status).toBe('ok');
    const good = await fs.readFile(target, 'utf8');
    const body = good.slice(0, good.lastIndexOf('}'));
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const hostile = `${body},${JSON.stringify(key)}:{"polluted":true}}`;
      await fs.writeFile(target, hostile);
      expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'malformed' });
      expect(await adapter.recordChainOutcome(outcomeCmd(CURRENT))).toEqual({
        outcome: 'refused',
        reason: 'record-unreadable',
      });
      expect(
        await adapter.recordChainIntent({ record: recordOf(CHAIN, 'chain-start-2', CURRENT), deadlineIso: deadline() }),
      ).toEqual({ outcome: 'refused', reason: 'record-unreadable' });
      expect(await fs.readFile(target, 'utf8')).toBe(hostile);
    }
  });

  it('refuses a stored record with an unknown key as unreadable', async () => {
    await adapter.recordChainIntent({ record: recordOf(CHAIN, ACTION_KEY, CURRENT), deadlineIso: deadline() });
    const target = fileOf(CURRENT);
    const good = JSON.parse(await fs.readFile(target, 'utf8')) as Record<string, unknown>;
    const hostile = JSON.stringify({ ...good, unknownKey: 'x' });
    await fs.writeFile(target, hostile);

    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'malformed' });
    expect(await adapter.recordChainOutcome(outcomeCmd(CURRENT))).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(
      await adapter.recordChainIntent({ record: recordOf(CHAIN, 'chain-start-2', CURRENT), deadlineIso: deadline() }),
    ).toEqual({ outcome: 'refused', reason: 'record-unreadable' });
    expect(await fs.readFile(target, 'utf8')).toBe(hostile);
  });

  it('refuses a stored record whose linkBranches is an array-like object as unreadable', async () => {
    await adapter.recordChainIntent({ record: recordOf(CHAIN, ACTION_KEY, CURRENT), deadlineIso: deadline() });
    const target = fileOf(CURRENT);
    const good = JSON.parse(await fs.readFile(target, 'utf8')) as Record<string, unknown>;
    await fs.writeFile(target, JSON.stringify({ ...good, linkBranches: ['work/one'] }));
    expect((await adapter.readChain(readCmd(CURRENT))).status).toBe('ok');

    const hostile = JSON.stringify({ ...good, linkBranches: { length: 1, 0: 'work/one' } });
    await fs.writeFile(target, hostile);
    expect(await adapter.readChain(readCmd(CURRENT))).toEqual({ status: 'unreadable', reason: 'malformed' });
    expect(await adapter.recordChainOutcome(outcomeCmd(CURRENT))).toEqual({
      outcome: 'refused',
      reason: 'record-unreadable',
    });
    expect(await fs.readFile(target, 'utf8')).toBe(hostile);
  });
});
