// Lane D4 (decision port plan, 2026-10-16): receipt journal file adapter and
// budget ledger. Costs use binary-exact values (0.25, 0.5, 0.75, 1) so the
// budget comparisons never depend on floating-point rounding.
//
// Lane K2 (decision-kernel plan, §3) extended the format: every line carries
// its consumer and every settled line its contextRef, latencyMs and question
// kinds. `rankingReceipt` builds the full envelope so each case still states
// only the field it is about.

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  FileDecisionReceiptJournalAdapter,
  MalformedReceiptLineError,
} from './FileDecisionReceiptJournalAdapter.adapter.js';
import { FileLockTimeoutError } from './file-store.js';
import { NotConfiguredReceiptJournal } from './NotConfiguredReceiptJournal.adapter.js';
import {
  CLAIM_TRIAGE_CONSUMER,
  KNOWLEDGE_RANKING_CONSUMER,
} from '../../application/ports/out/DecisionReceiptJournalPort.out-port.js';
import type { RankingDecisionCallReceipt } from '../../application/ports/out/DecisionReceiptJournalPort.out-port.js';

/** A reserved line's stateSha256 must be a lowercase hex SHA-256 digest. */
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);

/** A fixed contextRef in the ranking format, for cases that do not test it. */
const CONTEXT_REF = `ranking:lane-d4:${'d'.repeat(64)}`;

/** The K2 ranking envelope; each case overrides only what it is about. */
function rankingReceipt(
  overrides: Partial<RankingDecisionCallReceipt> = {},
): RankingDecisionCallReceipt {
  return {
    consumer: 'knowledge-ranking',
    contextRef: CONTEXT_REF,
    provider: 'jev',
    model: 'typesafe/jev-1.14',
    questionKinds: ['score'],
    latencyMs: 12,
    lexicalOrder: ['bk-1'],
    decidedOrder: ['bk-1'],
    ...overrides,
  };
}

/** chmod 0o000 cannot stop a root process from reading, so skip there. */
const itAsNonRoot = process.getuid?.() === 0 ? it.skip : it;

/**
 * A clock that answers the given readings in order and then holds the last
 * one, so a case states every reading its writer makes.
 */
function scriptedClock(readings: readonly Date[]): () => Date {
  const last = readings[readings.length - 1];
  if (last === undefined) {
    throw new Error('a scripted clock needs at least one reading');
  }
  let index = 0;
  return () => {
    const reading = readings[index] ?? last;
    index += 1;
    return new Date(reading.getTime());
  };
}

/** The JSONL line shapes, as written by the adapter. */
interface ReservedLine {
  kind: 'reserved';
  id: string;
  consumer?: string;
  assumedCostUsd: number;
  stateSha256: string;
  at: string;
}

interface SettledLine {
  kind: 'settled';
  reservationId: string;
  consumer?: string;
  contextRef?: string;
  provider: string;
  model: string;
  requestId?: string;
  costUsd: number;
  estimated: boolean;
  questionKinds?: string[];
  minConfidenceObserved?: number;
  latencyMs?: number;
  lexicalOrder: string[];
  decidedOrder: string[];
  unknownReason?: string;
  at: string;
}

type JournalLine = ReservedLine | SettledLine;

/**
 * Serialized journal lines that the parser refuses: a required field is
 * missing, null or the wrong type, an optional field has the wrong type, or a
 * declared array is given an array-like object. Each line parses as JSON and
 * fails the strict field validation with MalformedReceiptLineError.
 */
const REFUSED_JOURNAL_LINES: readonly (readonly [string, string])[] = [
  [
    'a missing required field',
    JSON.stringify({
      kind: 'reserved',
      assumedCostUsd: 0.25,
      stateSha256: SHA_A,
      at: '2026-01-15T10:00:00.000Z',
    }),
  ],
  [
    'a null field',
    JSON.stringify({
      kind: 'reserved',
      id: null,
      assumedCostUsd: 0.25,
      stateSha256: SHA_A,
      at: '2026-01-15T10:00:00.000Z',
    }),
  ],
  [
    'a wrong-type field',
    JSON.stringify({
      kind: 'reserved',
      id: 'bad-reservation',
      assumedCostUsd: '0.25',
      stateSha256: SHA_A,
      at: '2026-01-15T10:00:00.000Z',
    }),
  ],
  [
    'a wrong-type optional field',
    JSON.stringify({
      kind: 'settled',
      reservationId: 'other',
      consumer: 'knowledge-ranking',
      contextRef: CONTEXT_REF,
      provider: 'jev',
      model: 'typesafe/jev-1.14',
      costUsd: 0.25,
      estimated: false,
      latencyMs: '12',
      lexicalOrder: ['bk-1'],
      decidedOrder: ['bk-1'],
      at: '2026-01-15T10:00:00.000Z',
    }),
  ],
  [
    'an array-like value for a declared array',
    JSON.stringify({
      kind: 'settled',
      reservationId: 'other',
      consumer: 'knowledge-ranking',
      contextRef: CONTEXT_REF,
      provider: 'jev',
      model: 'typesafe/jev-1.14',
      costUsd: 0.25,
      estimated: false,
      lexicalOrder: { '0': 'bk-1', length: 1 },
      decidedOrder: ['bk-1'],
      at: '2026-01-15T10:00:00.000Z',
    }),
  ],
  [
    'an array-like optional array value',
    JSON.stringify({
      kind: 'settled',
      reservationId: 'other',
      consumer: 'knowledge-ranking',
      contextRef: CONTEXT_REF,
      provider: 'jev',
      model: 'typesafe/jev-1.14',
      costUsd: 0.25,
      estimated: false,
      questionKinds: { '0': 'score', length: 1 },
      lexicalOrder: ['bk-1'],
      decidedOrder: ['bk-1'],
      at: '2026-01-15T10:00:00.000Z',
    }),
  ],
];

/** An adapter whose clock always answers one instant. */
function adapterAt(
  stateDir: string,
  iso: string,
  options: { readonly lockTimeoutMs?: number } = {},
): FileDecisionReceiptJournalAdapter {
  return new FileDecisionReceiptJournalAdapter(stateDir, () => new Date(iso), options);
}

/** Reserve once at the given instant and return the reservation's id. */
async function reserveAt(stateDir: string, iso: string): Promise<string> {
  const reserved = await adapterAt(stateDir, iso).reserve({
    assumedCostUsd: 0.25,
    monthlyBudgetUsd: 1,
    stateSha256: SHA_A,
  });
  if (!reserved.ok) throw new Error('reserve must succeed');
  return reserved.reservationId;
}

/** Every file in the receipts directory, lock files included. */
async function receiptFileNames(stateDir: string): Promise<string[]> {
  const names = await fs.readdir(path.join(stateDir, 'decision-receipts'));
  return names.sort((a, b) => a.localeCompare(b));
}

async function readJournalLines(stateDir: string, month: string): Promise<JournalLine[]> {
  const raw = await fs.readFile(path.join(stateDir, 'decision-receipts', `${month}.jsonl`), 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as JournalLine);
}

describe('FileDecisionReceiptJournalAdapter', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-d4-receipts-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('reserves below budget and refuses at or above it', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );

    const below = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    expect(below).toEqual({ ok: true, reservationId: expect.any(String) });

    const at = await adapter.reserve({
      assumedCostUsd: 0.75,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_B,
    });
    expect(at).toEqual({ ok: false, reason: 'budget-exhausted' });

    const justBelow = await adapter.reserve({
      assumedCostUsd: 0.5,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_C,
    });
    expect(justBelow.ok).toBe(true);

    // Only the two accepted reservations were appended.
    expect(await adapter.monthSpendUsd(new Date('2026-01-20T00:00:00.000Z'))).toBe(0.75);
    const lines = await readJournalLines(tempDir, '2026-01');
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.kind === 'reserved')).toBe(true);
  });

  it('lets a settled cost replace the reserved assumed cost in the budget ledger', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.5,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve below budget must succeed');

    await adapter.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 }));
    expect(await adapter.monthSpendUsd(new Date('2026-01-20T00:00:00.000Z'))).toBe(0.125);

    // The settled cost freed budget: 0.125 + 0.75 stays below 1 and is allowed…
    const below = await adapter.reserve({ assumedCostUsd: 0.75, monthlyBudgetUsd: 1, stateSha256: SHA_B });
    expect(below.ok).toBe(true);
    // …and reaching the cap exactly is refused.
    const at = await adapter.reserve({ assumedCostUsd: 0.125, monthlyBudgetUsd: 1, stateSha256: SHA_B });
    expect(at).toEqual({ ok: false, reason: 'budget-exhausted' });
  });

  it('keeps the assumed cost and marks estimated when the receipt has no cost', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.5,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve below budget must succeed');

    await adapter.settle(reserved.reservationId, rankingReceipt({ unknownReason: 'timeout' }));

    const lines = await readJournalLines(tempDir, '2026-01');
    expect(lines).toHaveLength(2);
    const settled = lines[1] as SettledLine;
    expect(settled.reservationId).toBe(reserved.reservationId);
    expect(settled.costUsd).toBe(0.5);
    expect(settled.estimated).toBe(true);
    expect(settled.unknownReason).toBe('timeout');
    expect(await adapter.monthSpendUsd(new Date('2026-01-20T00:00:00.000Z'))).toBe(0.5);

    // A receipt that does report its cost is recorded with estimated: false.
    const second = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_D,
    });
    if (!second.ok) throw new Error('reserve below budget must succeed');
    await adapter.settle(second.reservationId, rankingReceipt({ costUsd: 0.125 }));
    const after = await readJournalLines(tempDir, '2026-01');
    const settledSecond = after[3] as SettledLine;
    expect(settledSecond.estimated).toBe(false);
    expect(settledSecond.costUsd).toBe(0.125);
  });

  it('keys months on UTC, so 23:30 on the last day stays in that UTC month', async () => {
    // A host running UTC+2 whose local clock reads 2026-01-31 23:30 (or even
    // 2026-02-01 00:30 local, i.e. 2026-01-31T22:30Z) is still inside UTC
    // January: the journal uses UTC getters only, never the local month.
    const lateJanuary = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-31T23:30:00.000Z'),
    );
    const beforeBoundary = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-31T22:30:00.000Z'),
    );

    const reserved = await lateJanuary.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve must succeed');
    const reservedEarlier = await beforeBoundary.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reservedEarlier.ok) throw new Error('reserve must succeed');
    await lateJanuary.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 }));
    await beforeBoundary.settle(reservedEarlier.reservationId, rankingReceipt());

    const januaryPath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
    await expect(fs.access(januaryPath)).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(tempDir, 'decision-receipts', '2026-02.jsonl')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readJournalLines(tempDir, '2026-01')).toHaveLength(4);

    // The next UTC month starts a fresh file and a fresh budget.
    const february = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-02-01T00:30:00.000Z'),
    );
    await february.reserve({ assumedCostUsd: 0.25, monthlyBudgetUsd: 1, stateSha256: SHA_B });
    expect(await readJournalLines(tempDir, '2026-02')).toHaveLength(1);
    expect(await february.monthSpendUsd(new Date('2026-02-15T00:00:00.000Z'))).toBe(0.25);
    // January: settled 0.125 (replaces its 0.25 reservation) + estimated 0.25.
    expect(await february.monthSpendUsd(new Date('2026-01-15T00:00:00.000Z'))).toBe(0.375);
  });

  it('throws on a corrupt line instead of skipping it, and preserves the file', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    await adapter.reserve({ assumedCostUsd: 0.25, monthlyBudgetUsd: 1, stateSha256: SHA_B });
    const filePath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');

    await fs.appendFile(filePath, '{"kind":"reser\n');
    const corrupted = await fs.readFile(filePath, 'utf8');

    await expect(adapter.monthSpendUsd(new Date('2026-01-20T00:00:00.000Z'))).rejects.toThrow(
      MalformedReceiptLineError,
    );
    await expect(
      adapter.reserve({ assumedCostUsd: 0.25, monthlyBudgetUsd: 1, stateSha256: SHA_B }),
    ).rejects.toThrow(MalformedReceiptLineError);

    // The refused reserve appended nothing to the corrupt file.
    expect(await fs.readFile(filePath, 'utf8')).toBe(corrupted);
  });

  it('fix round: the report read skips a corrupt line in either file and counts them', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve refused');
    await adapter.settle(reserved.reservationId, rankingReceipt());

    const receiptsPath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
    const outcomesPath = path.join(tempDir, 'decision-receipts', 'outcomes-2026-01.jsonl');
    await fs.appendFile(receiptsPath, '{"kind":"reser\n');
    await fs.appendFile(
      outcomesPath,
      `${JSON.stringify({
        consumer: 'knowledge-ranking',
        contextRef: CONTEXT_REF,
        kind: 'ranking-selection',
        value: ['bk-1'],
        at: '2026-01-15T10:05:00.000Z',
      })}\n{'nope'\n`,
    );

    const snapshot = await adapter.readJournal({ consumer: 'knowledge-ranking' });
    expect(snapshot.skippedLines).toBe(2);
    // The valid lines of both files survived the skips, in append order.
    expect(snapshot.receipts).toHaveLength(1);
    expect(snapshot.receipts[0]?.contextRef).toBe(CONTEXT_REF);
    expect(snapshot.outcomes).toHaveLength(1);
    expect(snapshot.outcomes[0]?.value).toEqual(['bk-1']);
  });

  it('fix round: the budget path still throws on the same corrupt files', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const receiptsPath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
    const outcomesPath = path.join(tempDir, 'decision-receipts', 'outcomes-2026-01.jsonl');
    await fs.mkdir(path.join(tempDir, 'decision-receipts'), { recursive: true });
    await fs.writeFile(receiptsPath, `{"kind":"reser\n`, 'utf8');
    await fs.writeFile(
      outcomesPath,
      `${JSON.stringify({
        consumer: 'knowledge-ranking',
        contextRef: CONTEXT_REF,
        kind: 'ranking-selection',
        value: ['bk-1'],
        at: '2026-01-15T10:05:00.000Z',
      })}\n{'nope'\n`,
      'utf8',
    );

    await expect(
      adapter.monthSpendUsd(new Date('2026-01-20T00:00:00.000Z')),
    ).rejects.toThrow(MalformedReceiptLineError);
  });

  it('lets only one of two concurrent reserves succeed at the budget edge', async () => {
    const clock = () => new Date('2026-03-15T10:00:00.000Z');
    const adapterA = new FileDecisionReceiptJournalAdapter(tempDir, clock);
    const adapterB = new FileDecisionReceiptJournalAdapter(tempDir, clock);
    const query = {
      assumedCostUsd: 0.5,
      monthlyBudgetUsd: 0.75,
      stateSha256: SHA_A,
    } as const;

    const results = await Promise.all([adapterA.reserve(query), adapterB.reserve(query)]);
    const accepted = results.filter((result) => result.ok);
    const refused = results.filter((result) => !result.ok);
    expect(accepted).toHaveLength(1);
    expect(refused).toEqual([{ ok: false, reason: 'budget-exhausted' }]);

    expect(await adapterA.monthSpendUsd(new Date('2026-03-20T00:00:00.000Z'))).toBe(0.5);
    expect(await readJournalLines(tempDir, '2026-03')).toHaveLength(1);
  });

  it('never writes under the owner-decision inbox decisions/', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve must succeed');
    await adapter.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 }));

    const created = await fs.readdir(tempDir, { recursive: true });
    expect(created.length).toBeGreaterThan(0);
    for (const entry of created) {
      expect(entry.split(path.sep)[0]).toBe('decision-receipts');
    }
    await expect(
      fs.access(path.join(tempDir, 'decision-receipts', '2026-01.jsonl')),
    ).resolves.toBeUndefined();
  });

  it('reports zero spend for a month with no journal file', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    expect(await adapter.monthSpendUsd(new Date('2026-03-01T00:00:00.000Z'))).toBe(0);
  });

  it('counts a settled entry whose reservation lives outside the month file', async () => {
    // Hand-written orphan settled line: a paid call is never invisible.
    const filePath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${JSON.stringify({
        kind: 'settled',
        reservationId: 'orphan',
        provider: 'jev',
        model: 'typesafe/jev-1.14',
        costUsd: 0.25,
        estimated: false,
        lexicalOrder: ['bk-1'],
        decidedOrder: ['bk-1'],
        at: '2026-01-02T00:00:00.000Z',
      })}\n`,
      'utf8',
    );
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    expect(await adapter.monthSpendUsd(new Date('2026-01-20T00:00:00.000Z'))).toBe(0.25);
  });

  it('refuses to settle an unknown reservation even when a cost is reported, leaving the file unchanged', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve below budget must succeed');
    const before = await fs.readFile(
      path.join(tempDir, 'decision-receipts', '2026-01.jsonl'),
      'utf8',
    );

    await expect(
      adapter.settle('no-such-reservation', rankingReceipt({ costUsd: 0.125 })),
    ).rejects.toThrow(/unknown reservation/);

    // Nothing was appended for the refused settle.
    expect(await fs.readFile(path.join(tempDir, 'decision-receipts', '2026-01.jsonl'), 'utf8')).toBe(
      before,
    );
  });

  it('refuses a second settle of the same reservation, leaving spend unchanged', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.5,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve below budget must succeed');
    const receipt = rankingReceipt({ costUsd: 0.125 });
    await adapter.settle(reserved.reservationId, receipt);

    await expect(adapter.settle(reserved.reservationId, receipt)).rejects.toThrow(
      /already settled/,
    );
    // Spend still reflects the single settled cost.
    expect(await adapter.monthSpendUsd(new Date('2026-01-20T00:00:00.000Z'))).toBe(0.125);
  });

  itAsNonRoot('refuses reserve and monthSpendUsd when the month file is unreadable', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    expect(reserved.ok).toBe(true);
    const filePath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
    await fs.chmod(filePath, 0o000);
    try {
      await expect(adapter.monthSpendUsd(new Date('2026-01-20T00:00:00.000Z'))).rejects.toMatchObject(
        { code: 'EACCES' },
      );
      await expect(
        adapter.reserve({ assumedCostUsd: 0.25, monthlyBudgetUsd: 1, stateSha256: SHA_B }),
      ).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      await fs.chmod(filePath, 0o644);
    }
  });

  it('times out with the configured lockTimeoutMs against a pre-existing lock file', async () => {
    const receiptsDir = path.join(tempDir, 'decision-receipts');
    await fs.mkdir(receiptsDir, { recursive: true });
    // A lock held by some other process is never taken over.
    await fs.writeFile(
      path.join(receiptsDir, '2026-01.jsonl.lock'),
      `${process.pid + 1}-notourtoken-${Date.now()}`,
      'utf8',
    );
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
      { lockTimeoutMs: 200 },
    );
    await expect(
      adapter.reserve({ assumedCostUsd: 0.25, monthlyBudgetUsd: 1, stateSha256: SHA_A }),
    ).rejects.toThrow(FileLockTimeoutError);
    // The foreign lock file was left in place.
    await expect(
      fs.access(path.join(receiptsDir, '2026-01.jsonl.lock')),
    ).resolves.toBeUndefined();
  });

  it('refuses to settle against a corrupt month file and appends nothing', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve below budget must succeed');
    const filePath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
    await fs.appendFile(filePath, '{"kind":"settl\n');
    const corrupted = await fs.readFile(filePath, 'utf8');

    await expect(
      adapter.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 })),
    ).rejects.toThrow(MalformedReceiptLineError);

    expect(await fs.readFile(filePath, 'utf8')).toBe(corrupted);
  });

  it('refuses to settle a reservation of a malformed previous month file and appends nothing', async () => {
    const reservationId = await reserveAt(tempDir, '2026-01-31T23:30:00.000Z');
    const previousPath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
    await fs.appendFile(previousPath, '{"kind":"settl\n');
    const corrupted = await fs.readFile(previousPath, 'utf8');

    await expect(
      adapterAt(tempDir, '2026-02-01T00:30:00.000Z').settle(
        reservationId,
        rankingReceipt({ costUsd: 0.125 }),
      ),
    ).rejects.toThrow(MalformedReceiptLineError);

    expect(await fs.readFile(previousPath, 'utf8')).toBe(corrupted);
    expect(await receiptFileNames(tempDir)).toEqual(['2026-01.jsonl']);
  });

  it('settles a reservation of the current month whatever the previous month file holds', async () => {
    const reservationId = await reserveAt(tempDir, '2026-02-01T00:10:00.000Z');
    const previousPath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
    await fs.writeFile(previousPath, '{"kind":"settl\n');

    await adapterAt(tempDir, '2026-02-01T00:30:00.000Z').settle(
      reservationId,
      rankingReceipt({ costUsd: 0.125 }),
    );

    const lines = await readJournalLines(tempDir, '2026-02');
    expect(lines.map((line) => line.kind)).toEqual(['reserved', 'settled']);
  });

  it.each(REFUSED_JOURNAL_LINES)(
    'refuses a journal line with %s and appends nothing on settle',
    async (_caseName, line) => {
      const adapter = new FileDecisionReceiptJournalAdapter(
        tempDir,
        () => new Date('2026-01-15T10:00:00.000Z'),
      );
      const reserved = await adapter.reserve({
        assumedCostUsd: 0.25,
        monthlyBudgetUsd: 1,
        stateSha256: SHA_A,
      });
      if (!reserved.ok) throw new Error('reserve below budget must succeed');
      const filePath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
      await fs.appendFile(filePath, `${line}\n`, 'utf8');
      const before = await fs.readFile(filePath, 'utf8');

      await expect(
        adapter.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 })),
      ).rejects.toThrow(MalformedReceiptLineError);

      expect(await fs.readFile(filePath, 'utf8')).toBe(before);
      const lines = await readJournalLines(tempDir, '2026-01');
      expect(lines).toHaveLength(2);
      expect(lines[0]?.kind).toBe('reserved');
      expect(lines[1]).toBeDefined();
    },
  );

  it('ignores an unknown key on a serialized line and parses its declared fields', async () => {
    const filePath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${JSON.stringify({
        kind: 'settled',
        reservationId: 'orphan',
        consumer: KNOWLEDGE_RANKING_CONSUMER,
        contextRef: CONTEXT_REF,
        provider: 'jev',
        model: 'typesafe/jev-1.14',
        costUsd: 0.25,
        estimated: false,
        lexicalOrder: ['bk-1'],
        decidedOrder: ['bk-1'],
        at: '2026-01-02T00:00:00.000Z',
        unexpectedKey: { nested: true },
      })}\n`,
      'utf8',
    );
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );

    expect(await adapter.monthSpendUsd(new Date('2026-01-20T00:00:00.000Z'))).toBe(0.25);
    const snapshot = await adapter.readJournal({ consumer: KNOWLEDGE_RANKING_CONSUMER });
    expect(snapshot.skippedLines).toBe(0);
    expect(snapshot.receipts).toHaveLength(1);
    expect(snapshot.receipts[0]).toMatchObject({
      consumer: KNOWLEDGE_RANKING_CONSUMER,
      contextRef: CONTEXT_REF,
      provider: 'jev',
      model: 'typesafe/jev-1.14',
      costUsd: 0.25,
      estimated: false,
      lexicalOrder: ['bk-1'],
      decidedOrder: ['bk-1'],
    });
    expect(Object.hasOwn(snapshot.receipts[0] ?? {}, 'unexpectedKey')).toBe(false);
  });

  it('ignores reserved keys on a serialized line without prototype pollution', async () => {
    const filePath = path.join(tempDir, 'decision-receipts', '2026-01.jsonl');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${[
        '{"kind":"settled","reservationId":"orphan","consumer":"knowledge-ranking",',
        `"contextRef":${JSON.stringify(CONTEXT_REF)},"provider":"jev",`,
        '"model":"typesafe/jev-1.14","costUsd":0.25,"estimated":false,',
        '"lexicalOrder":["bk-1"],"decidedOrder":["bk-1"],',
        '"at":"2026-01-02T00:00:00.000Z",',
        '"__proto__":{"polluted":true},"constructor":"ignored","prototype":"ignored"}\n',
      ].join('')}`,
      'utf8',
    );
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );

    expect(await adapter.monthSpendUsd(new Date('2026-01-20T00:00:00.000Z'))).toBe(0.25);
    const snapshot = await adapter.readJournal({ consumer: KNOWLEDGE_RANKING_CONSUMER });
    expect(snapshot.skippedLines).toBe(0);
    expect(snapshot.receipts).toHaveLength(1);
    expect(snapshot.receipts[0]?.costUsd).toBe(0.25);
    expect(snapshot.receipts[0]?.contextRef).toBe(CONTEXT_REF);
    expect(Reflect.get({}, 'polluted')).toBeUndefined();
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(Object.hasOwn(snapshot.receipts[0] ?? {}, key)).toBe(false);
    }
  });

  it('writes exactly the declared key sets for a reserved and a settled line', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve below budget must succeed');
    await adapter.settle(reserved.reservationId, rankingReceipt({
      requestId: 'req-1',
      costUsd: 0.125,
      lexicalOrder: ['bk-1', 'bk-2'],
      decidedOrder: ['bk-2', 'bk-1'],
    }));

    const raw = await fs.readFile(
      path.join(tempDir, 'decision-receipts', '2026-01.jsonl'),
      'utf8',
    );
    const [reservedLine, settledLine] = raw
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(Object.keys(reservedLine).sort()).toEqual([
      'assumedCostUsd',
      'at',
      'consumer',
      'id',
      'kind',
      'stateSha256',
    ]);
    expect(Object.keys(settledLine).sort()).toEqual([
      'at',
      'consumer',
      'contextRef',
      'costUsd',
      'decidedOrder',
      'estimated',
      'kind',
      'latencyMs',
      'lexicalOrder',
      'model',
      'provider',
      'questionKinds',
      'requestId',
      'reservationId',
    ]);
  });

  it('refuses a reserve whose stateSha256 is not a lowercase hex SHA-256', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    await expect(
      adapter.reserve({ assumedCostUsd: 0.25, monthlyBudgetUsd: 1, stateSha256: 'not-hex' }),
    ).rejects.toThrow(/stateSha256/);
    await expect(
      adapter.reserve({ assumedCostUsd: 0.25, monthlyBudgetUsd: 1, stateSha256: 'A'.repeat(64) }),
    ).rejects.toThrow(/stateSha256/);
    await expect(
      adapter.reserve({ assumedCostUsd: 0.25, monthlyBudgetUsd: 1, stateSha256: 'a'.repeat(63) }),
    ).rejects.toThrow(/stateSha256/);
  });

  it('settles once when the month changes between two writers', async () => {
    const january = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const february = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-02-01T00:30:00.000Z'),
    );
    const reserved = await january.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve must succeed');

    // The writer on the far side of the month boundary settles first, so the
    // settled line lands in February's file.
    await february.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 }));

    // The first writer's clock still reads January on its first reading and
    // February on every reading after it: the settle must notice the change,
    // hold February's lock as well and find the line the other writer settled.
    const drifting = new FileDecisionReceiptJournalAdapter(
      tempDir,
      scriptedClock([
        new Date('2026-01-31T23:59:00.000Z'),
        new Date('2026-02-01T00:01:00.000Z'),
      ]),
    );

    await expect(
      drifting.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.25 })),
    ).rejects.toThrow(/already settled/);

    // One settled line in total: February holds it, January holds only the
    // reservation it made.
    const januaryLines = await readJournalLines(tempDir, '2026-01');
    const februaryLines = await readJournalLines(tempDir, '2026-02');
    expect(januaryLines.filter((line) => line.kind === 'settled')).toHaveLength(0);
    expect(februaryLines.filter((line) => line.kind === 'settled')).toHaveLength(1);
    // The month's spend still counts the one settled cost.
    expect(await january.monthSpendUsd(new Date('2026-02-20T00:00:00.000Z'))).toBe(0.125);
  });

  it('refuses to settle when the month will not hold', async () => {
    const january = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await january.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve must succeed');

    // Every reading of the settle crosses the month boundary, so no pair of
    // locks ever covers one month.
    const drifting = new FileDecisionReceiptJournalAdapter(
      tempDir,
      scriptedClock([
        new Date('2026-01-15T10:00:00.000Z'),
        new Date('2026-02-01T00:30:00.000Z'),
        new Date('2026-01-15T10:00:00.000Z'),
        new Date('2026-02-01T00:30:00.000Z'),
      ]),
    );

    await expect(
      drifting.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 })),
    ).rejects.toThrow(
      /^FileDecisionReceiptJournalAdapter could not settle: the month changed while the locks were taken$/,
    );

    // Nothing was appended: the reservation is still the only line.
    const lines = await readJournalLines(tempDir, '2026-01');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.kind).toBe('reserved');
    await expect(
      fs.access(path.join(tempDir, 'decision-receipts', '2026-02.jsonl')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('waits for the lock of the previous month before it settles', async () => {
    const january = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await january.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve must succeed');

    // Another writer holds January's lock: a settle on the far side of the
    // month boundary waits for it and refuses when the wait runs out.
    const receiptsDir = path.join(tempDir, 'decision-receipts');
    await fs.writeFile(
      path.join(receiptsDir, '2026-01.jsonl.lock'),
      `${process.pid + 1}-notourtoken-${Date.now()}`,
      'utf8',
    );
    const february = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-02-01T00:30:00.000Z'),
      { lockTimeoutMs: 200 },
    );

    await expect(
      february.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 })),
    ).rejects.toThrow(FileLockTimeoutError);

    // Nothing was appended: the reservation is still the only line, and no
    // settled line was written to February's file.
    const lines = await readJournalLines(tempDir, '2026-01');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.kind).toBe('reserved');
    await expect(
      fs.access(path.join(receiptsDir, '2026-02.jsonl')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('starts over once and settles in the new month when the month changes under the locks', async () => {
    const reservationId = await reserveAt(tempDir, '2025-12-31T23:50:00.000Z');
    const drifting = new FileDecisionReceiptJournalAdapter(
      tempDir,
      scriptedClock([
        new Date('2025-12-31T23:59:59.000Z'),
        new Date('2026-01-01T00:00:01.000Z'),
        new Date('2026-01-01T00:00:02.000Z'),
        new Date('2026-01-01T00:00:03.000Z'),
      ]),
    );

    await drifting.settle(reservationId, rankingReceipt({ costUsd: 0.125 }));

    // Both files, and no lock file of either attempt.
    expect(await receiptFileNames(tempDir)).toEqual(['2025-12.jsonl', '2026-01.jsonl']);
    expect(await readJournalLines(tempDir, '2025-12')).toHaveLength(1);
    const lines = await readJournalLines(tempDir, '2026-01');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      kind: 'settled',
      reservationId,
      at: '2026-01-01T00:00:03.000Z',
    });
  });

  it('takes the lock of the current month before the previous one across a year change', async () => {
    const reservationId = await reserveAt(tempDir, '2025-12-31T23:50:00.000Z');
    const receiptsDir = path.join(tempDir, 'decision-receipts');
    const previousLock = path.join(receiptsDir, '2025-12.jsonl.lock');
    await fs.writeFile(previousLock, `${process.pid + 1}-notourtoken-${Date.now()}`, 'utf8');

    const settling = adapterAt(tempDir, '2026-01-01T00:10:00.000Z').settle(
      reservationId,
      rankingReceipt({ costUsd: 0.125 }),
    );
    // While the previous month's lock is held elsewhere, the settle already
    // holds the current month's: the order an outcome append uses too.
    // The settle cannot succeed before the other lock is gone, so its end is the only limit of this wait:
    // a fixed time would measure the disk.
    let ended = false;
    const end = (): void => { ended = true; };
    void settling.then(end, end);
    try {
      let names = await receiptFileNames(tempDir);
      while (!ended && !names.includes('2026-01.jsonl.lock')) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        names = await receiptFileNames(tempDir);
      }
      expect(names).toContain('2026-01.jsonl.lock');
      expect(names).not.toContain('2026-01.jsonl');
    } finally {
      await fs.unlink(previousLock);
      await settling;
    }

    expect(await receiptFileNames(tempDir)).toEqual(['2025-12.jsonl', '2026-01.jsonl']);
  });

  it('releases the lock of the current month when the previous one is not available', async () => {
    const reservationId = await reserveAt(tempDir, '2026-01-31T23:50:00.000Z');
    const foreignLock = path.join(tempDir, 'decision-receipts', '2026-01.jsonl.lock');
    await fs.writeFile(foreignLock, `${process.pid + 1}-notourtoken-${Date.now()}`, 'utf8');

    await expect(
      adapterAt(tempDir, '2026-02-01T00:10:00.000Z', { lockTimeoutMs: 100 }).settle(
        reservationId,
        rankingReceipt({ costUsd: 0.125 }),
      ),
    ).rejects.toThrow(FileLockTimeoutError);

    // Only the other holder's lock is left.
    expect(await receiptFileNames(tempDir)).toEqual(['2026-01.jsonl', '2026-01.jsonl.lock']);
  });

  it('refuses a reservation older than the previous month and releases both locks', async () => {
    const reservationId = await reserveAt(tempDir, '2026-01-15T10:00:00.000Z');

    await expect(
      adapterAt(tempDir, '2026-03-01T00:10:00.000Z').settle(
        reservationId,
        rankingReceipt({ costUsd: 0.125 }),
      ),
    ).rejects.toThrow(/cannot settle unknown reservation/);

    expect(await receiptFileNames(tempDir)).toEqual(['2026-01.jsonl']);
    expect(await readJournalLines(tempDir, '2026-01')).toHaveLength(1);
  });

  it('joins an outcome to a stored receipt of the previous month by its consumer', async () => {
    // A settled line in the stored format, not written by the code under test.
    const receiptsDir = path.join(tempDir, 'decision-receipts');
    await fs.mkdir(receiptsDir, { recursive: true });
    await fs.writeFile(
      path.join(receiptsDir, '2026-01.jsonl'),
      '{"kind":"settled","reservationId":"r-1","consumer":"claim-triage","contextRef":"ref-stored",' +
        '"provider":"jev","model":"typesafe/jev-1.14","costUsd":0.25,"estimated":false,' +
        '"questionKinds":["choice"],"latencyMs":12,"lexicalOrder":[],"decidedOrder":[],' +
        '"at":"2026-01-31T23:00:00.000Z"}\n',
      'utf8',
    );
    const adapter = adapterAt(tempDir, '2026-02-01T00:10:00.000Z');
    const outcome = {
      contextRef: 'ref-stored',
      kind: 'triage-disposition',
      value: ['promote'],
      at: '2026-02-01T00:10:00.000Z',
    } as const;

    await adapter.appendOutcome({ ...outcome, consumer: KNOWLEDGE_RANKING_CONSUMER });
    await adapter.appendOutcome({ ...outcome, consumer: CLAIM_TRIAGE_CONSUMER });

    const raw = await fs.readFile(path.join(receiptsDir, 'outcomes-2026-02.jsonl'), 'utf8');
    expect(raw.trimEnd().split('\n').map((line) => JSON.parse(line) as unknown)).toEqual([
      { ...outcome, consumer: CLAIM_TRIAGE_CONSUMER },
    ]);
  });

  it('stamps the settled line from the reading taken under both locks', async () => {
    // The reserve reads the clock once; the settle reads it before the locks
    // and again while both are held.
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      scriptedClock([
        new Date('2026-04-10T10:00:00.000Z'),
        new Date('2026-04-10T10:00:05.000Z'),
        new Date('2026-04-10T10:00:07.000Z'),
      ]),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve must succeed');

    await adapter.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 }));

    const lines = await readJournalLines(tempDir, '2026-04');
    expect(lines).toHaveLength(2);
    const settled = lines[1] as SettledLine;
    expect(settled.at).toBe('2026-04-10T10:00:07.000Z');
    expect(settled.costUsd).toBe(0.125);
  });

  it('skips an outcome that only another consumer settled', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve must succeed');
    await adapter.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 }));

    // The outcome belongs to another consumer: it joins no receipt of its own
    // and is skipped, exactly as a reference with no receipt is.
    await adapter.appendOutcome({
      consumer: CLAIM_TRIAGE_CONSUMER,
      contextRef: CONTEXT_REF,
      kind: 'triage-disposition',
      value: ['bk-1'],
      at: '2026-01-15T10:05:00.000Z',
    });

    // No outcome line was written.
    await expect(
      fs.access(path.join(tempDir, 'decision-receipts', 'outcomes-2026-01.jsonl')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const snapshot = await adapter.readJournal({ consumer: CLAIM_TRIAGE_CONSUMER });
    expect(snapshot.receipts).toHaveLength(0);
    expect(snapshot.outcomes).toHaveLength(0);
  });

  it('joins an outcome to a receipt of its own consumer', async () => {
    const adapter = new FileDecisionReceiptJournalAdapter(
      tempDir,
      () => new Date('2026-01-15T10:00:00.000Z'),
    );
    const reserved = await adapter.reserve({
      assumedCostUsd: 0.25,
      monthlyBudgetUsd: 1,
      stateSha256: SHA_A,
    });
    if (!reserved.ok) throw new Error('reserve must succeed');
    await adapter.settle(reserved.reservationId, rankingReceipt({ costUsd: 0.125 }));

    await adapter.appendOutcome({
      consumer: KNOWLEDGE_RANKING_CONSUMER,
      contextRef: CONTEXT_REF,
      kind: 'ranking-selection',
      value: ['bk-1'],
      at: '2026-01-15T10:05:00.000Z',
    });

    // The outcome is recorded in its own file, with exactly its declared keys.
    const outcomesRaw = await fs.readFile(
      path.join(tempDir, 'decision-receipts', 'outcomes-2026-01.jsonl'),
      'utf8',
    );
    const outcomes = outcomesRaw
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(outcomes).toEqual([
      {
        consumer: KNOWLEDGE_RANKING_CONSUMER,
        contextRef: CONTEXT_REF,
        kind: 'ranking-selection',
        value: ['bk-1'],
        at: '2026-01-15T10:05:00.000Z',
      },
    ]);

    // The report reads the receipt and the outcome under the same consumer.
    const snapshot = await adapter.readJournal({ consumer: KNOWLEDGE_RANKING_CONSUMER });
    expect(snapshot.receipts).toHaveLength(1);
    expect(snapshot.outcomes).toHaveLength(1);
    expect(snapshot.outcomes[0]?.contextRef).toBe(snapshot.receipts[0]?.contextRef);
  });
});

describe('NotConfiguredReceiptJournal', () => {
  it('refuses every reservation with not-configured and reports zero spend', async () => {
    const journal = new NotConfiguredReceiptJournal();
    expect(
      await journal.reserve({ assumedCostUsd: 0.25, monthlyBudgetUsd: 1, stateSha256: SHA_A }),
    ).toEqual({ ok: false, reason: 'not-configured' });
    expect(await journal.monthSpendUsd(new Date('2026-01-15T00:00:00.000Z'))).toBe(0);
    await expect(
      journal.settle('any', rankingReceipt()),
    ).rejects.toThrow(/not configured/);
    // Outcomes are best effort: without a durable store one is skipped.
    await expect(
      journal.appendOutcome({
        consumer: 'knowledge-ranking',
        contextRef: CONTEXT_REF,
        kind: 'ranking-selection',
        value: ['bk-1'],
        at: '2026-01-15T00:00:00.000Z',
      }),
    ).resolves.toBeUndefined();
  });
});
