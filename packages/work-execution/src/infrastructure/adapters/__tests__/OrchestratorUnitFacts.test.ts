import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, renameSync, symlinkSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readUnitFacts, type OrchestratorUnitFactsOrder } from '../OrchestratorUnitFacts.helper.js';

/**
 * While `total` is set, a folder listing goes on after its real entries with made-up names up to that many, so a
 * listing at the entry cap needs no folder of that size. `listed` counts the names handed out.
 */
const listing = vi.hoisted(() => ({ total: undefined as number | undefined, listed: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      const directory = await actual.opendir(...args);
      const { total } = listing;
      if (total === undefined) return directory;
      const readReal = directory.read.bind(directory) as () => Promise<{ readonly name: string } | null>;
      let realEnded = false;
      listing.listed = 0;
      const read = async (): Promise<{ readonly name: string } | null> => {
        const entry = realEnded ? null : await readReal();
        realEnded = entry === null;
        if (entry === null && listing.listed >= total) return null;
        listing.listed += 1;
        return entry ?? { name: `e-${listing.listed}` };
      };
      return Object.assign(directory, { read });
    },
  };
});

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orchestrator-unit-facts-'));
});

afterEach(async () => {
  listing.total = undefined;
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(movedRoot(), { recursive: true, force: true });
});

/** The name a test gives the tick directory when it swaps that directory away. */
function movedRoot(): string {
  return path.join(path.dirname(root), `${path.basename(root)}-moved`);
}

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function writeBriefs(lane: string, dispatch: string | null, notes: string | null): Promise<void> {
  await fs.mkdir(path.join(root, 'briefs'), { recursive: true });
  if (dispatch !== null) await fs.writeFile(path.join(root, 'briefs', `${lane}.dispatch.md`), dispatch);
  if (notes !== null) await fs.writeFile(path.join(root, 'briefs', `${lane}.notes.md`), notes);
}

async function writeScopedBriefs(
  scope: { readonly projectId: string; readonly planId: string },
  lane: string,
  notes: string,
): Promise<void> {
  const briefs = path.join(root, 'briefs', scope.projectId, scope.planId);
  await fs.mkdir(briefs, { recursive: true });
  await fs.writeFile(path.join(briefs, `${lane}.dispatch.md`), DISPATCH);
  await fs.writeFile(path.join(briefs, `${lane}.notes.md`), notes);
}

function notesText(options: { title?: string; tier?: string; depends?: string; owned?: string; extra?: string }): string {
  return [
    options.title === undefined ? null : `PR_TITLE: ${options.title}`,
    options.tier === undefined ? null : `TIER: ${options.tier}`,
    options.depends === undefined ? null : `DEPENDS: ${options.depends}`,
    options.owned === undefined ? null : `OWNED: ${options.owned}`,
    options.extra ?? '',
    '',
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

const DISPATCH = '# One unit\n\nBody text.\n';

interface LaneOptions {
  readonly lane: string;
  readonly planTier?: 0 | 1 | 2 | null;
  readonly merged?: boolean;
}

function laneOf(options: LaneOptions): { lane: string; planTier: 0 | 1 | 2 | null; merged: boolean } {
  return { lane: options.lane, planTier: options.planTier ?? null, merged: options.merged ?? false };
}

async function receiptFor(lane: string, lines: readonly string[]): Promise<void> {
  await fs.mkdir(path.join(root, 'fable-receipts'), { recursive: true });
  await fs.writeFile(path.join(root, 'fable-receipts', `${lane}.receipt`), `${lines.join('\n')}\n`);
}

async function receiptWithHashes(lane: string): Promise<void> {
  const brief = await fs.readFile(path.join(root, 'briefs', `${lane}.dispatch.md`));
  const notes = await fs.readFile(path.join(root, 'briefs', `${lane}.notes.md`));
  await receiptFor(lane, [
    `Lane: ${lane}`,
    'Verdict: PASS',
    `Brief-SHA256: ${sha256Of(brief)}`,
    `Notes-SHA256: ${sha256Of(notes)}`,
  ]);
}

const EMPTY_INPUT = { approvedOrders: null, openPullRequestFiles: null };

describe('readUnitFacts', () => {
  it('reads the facts of a lane from notes in their real form', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'One unit works', tier: '1', depends: 'none', owned: 'packages/a' }));
    await fs.writeFile(path.join(root, 'day-state.md'), '# Day state\n');
    const facts = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a', planTier: 1 })],
      approvedOrders: [],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(facts.dayState).toBe('# Day state\n');
    expect(facts.units).toHaveLength(1);
    const unit = facts.units[0]!;
    expect(unit.lane).toBe('lane-a');
    expect(unit.title).toBe('One unit works');
    expect(unit.tierText).toBe('1');
    expect(unit.tier2).toBe(false);
    expect(unit.briefFiles).toBe(true);
    expect(unit.held).toBe(false);
    expect(unit.reviewed).toBe(false);
    expect(unit.merged).toBe(false);
    expect(unit.dependenciesMerged).toBe(true);
    expect(unit.approvedOrder).toBe(false);
    expect(unit.pathsFree).toBe(true);
  });

  it('reads an edit after review as unreviewed', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'One unit works', tier: '1', depends: 'none', owned: 'packages/a' }));
    await receiptWithHashes('lane-a');
    const reviewed = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a', planTier: 1 })],
      sha256: sha256Of,
    });
    expect(reviewed.units[0]!.reviewed).toBe(true);
    await fs.appendFile(path.join(root, 'briefs', 'lane-a.notes.md'), '\nGATE: yarn lint\n');
    const edited = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a', planTier: 1 })],
      sha256: sha256Of,
    });
    expect(edited.units[0]!.reviewed).toBe(false);
  });

  it('reads a missing receipt as unreviewed and a malformed one as unknown', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'One unit works', tier: '1', depends: 'none', owned: 'packages/a' }));
    const missing = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(missing.units[0]!.reviewed).toBe(false);
    await receiptFor('lane-a', ['Lane: lane-a', 'Lane: lane-a', 'Verdict: PASS']);
    const repeated = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(repeated.units[0]!.reviewed).toBe(null);
    await receiptFor('lane-a', ['Lane: lane-a', 'Verdict: PASS', 'GATE: yarn lint', 'Notes-SHA256: x']);
    const unknownKey = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(unknownKey.units[0]!.reviewed).toBe(null);
    await receiptFor('lane-a', ['Lane: lane-a', 'Verdict: FAIL']);
    const refused = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(refused.units[0]!.reviewed).toBe(null);
  });

  it('treats a unit as Tier 2 when either tier source says 2 or is unknown or they disagree', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ tier: '2' }));
    const says2 = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a', planTier: 1 })],
      sha256: sha256Of,
    });
    expect(says2.units[0]!.tier2).toBe(true);
    await writeBriefs('lane-a', DISPATCH, notesText({ tier: '1' }));
    const disagrees = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a', planTier: 0 })],
      sha256: sha256Of,
    });
    expect(disagrees.units[0]!.tier2).toBe(true);
    const unknownPlan = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(unknownPlan.units[0]!.tier2).toBe(true);
    await writeBriefs('lane-a', DISPATCH, notesText({}));
    const unknownNotes = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a', planTier: 1 })],
      sha256: sha256Of,
    });
    expect(unknownNotes.units[0]!.tier2).toBe(true);
    await writeBriefs('lane-a', DISPATCH, notesText({ tier: '1' }));
    const agreed = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a', planTier: 1 })],
      sha256: sha256Of,
    });
    expect(agreed.units[0]!.tier2).toBe(false);
    await fs.rm(path.join(root, 'briefs', 'lane-a.notes.md'));
    const missingNotes = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a', planTier: 1 })],
      sha256: sha256Of,
    });
    expect(missingNotes.units[0]!.tier2).toBe(true);
  });

  it('reads a dependency that is no known lane as unknown', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ depends: 'lane-b' }));
    const unlisted = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(unlisted.units[0]!.dependenciesMerged).toBe(null);
    const merged = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' }), laneOf({ lane: 'lane-b', merged: true })],
      sha256: sha256Of,
    });
    expect(merged.units[0]!.dependenciesMerged).toBe(true);
    const open = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' }), laneOf({ lane: 'lane-b', merged: false })],
      sha256: sha256Of,
    });
    expect(open.units[0]!.dependenciesMerged).toBe(false);
    const blockedByOpen = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' }), laneOf({ lane: 'lane-b', merged: false }), laneOf({ lane: 'lane-c', merged: true })],
      sha256: sha256Of,
    });
    await writeBriefs('lane-a', DISPATCH, notesText({ depends: 'lane-c, lane-b' }));
    expect(blockedByOpen.units[0]!.dependenciesMerged).toBe(false);
  });

  it('keeps an order of a longer lane name from blocking a shorter one', async () => {
    await writeBriefs('lane', DISPATCH, notesText({ tier: '1', depends: 'none', owned: 'packages/a, packages/b' }));
    await writeBriefs('lane-2', DISPATCH, notesText({ tier: '1', depends: 'none', owned: 'packages/c' }));
    const orders = [
      { id: 'wo-fleet-v2-lane-2-001', ownedPaths: ['packages/c/sub'] as const },
      { id: 'wo-fleet-v2-lane-001', ownedPaths: ['packages/b'] as const },
    ];
    const facts = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane' }), laneOf({ lane: 'lane-2' })],
      approvedOrders: orders,
      openPullRequestFiles: ['packages/a'],
      sha256: sha256Of,
    });
    const short = facts.units.find((unit) => unit.lane === 'lane')!;
    const long = facts.units.find((unit) => unit.lane === 'lane-2')!;
    // The longer lane owns the order that both prefixes fit; the shorter one keeps only its own.
    expect(long.approvedOrder).toBe(true);
    expect(long.pathsFree).toBe(true);
    expect(short.approvedOrder).toBe(true);
    // lane's own order does not block it, but the open pull request file does.
    expect(short.pathsFree).toBe(false);
    expect(facts.units).toHaveLength(2);
  });

  it('reads a missing directory or unreadable list as unknown', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'One unit works', tier: '1' }));
    const missing = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: path.join(root, 'no-such-dir'),
      lanes: [laneOf({ lane: 'lane-a', merged: true })],
      sha256: sha256Of,
    });
    expect(missing.dayState).toBe(null);
    const unit = missing.units[0]!;
    expect(unit.title).toBe(null);
    expect(unit.tierText).toBe(null);
    expect(unit.briefFiles).toBe(null);
    expect(unit.held).toBe(null);
    expect(unit.reviewed).toBe(null);
    expect(unit.merged).toBe(true);
    expect(unit.dependenciesMerged).toBe(null);
    const linked = await fs.symlink(path.join(root, 'briefs'), path.join(root, 'linked'), 'dir');
    expect(linked).toBe(undefined);
    const throughLink = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: path.join(root, 'linked'),
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(throughLink.dayState).toBe(null);
    expect(throughLink.units[0]!.title).toBe(null);
    const relative = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: 'relative/dir',
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(relative.dayState).toBe(null);
    const heldNull = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: null,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(heldNull.dayState).toBe(null);
    expect(heldNull.units[0]!.held).toBe(null);
  });

  it('opens no file for a lane name outside the allowed form', async () => {
    await writeBriefs('../x', DISPATCH, notesText({ title: 'Escaped', tier: '1' }));
    const facts = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: '../x' })],
      sha256: sha256Of,
    });
    const unit = facts.units[0]!;
    expect(unit.lane).toBe('../x');
    expect(unit.title).toBe(null);
    expect(unit.tierText).toBe(null);
    expect(unit.briefFiles).toBe(null);
    expect(unit.held).toBe(null);
    expect(unit.reviewed).toBe(null);
    expect(unit.dependenciesMerged).toBe(null);
    expect(unit.pathsFree).toBe(null);
  });

  it('refuses links, non-regular files and oversized files', async () => {
    await writeBriefs('lane-a', DISPATCH, null);
    await fs.writeFile(path.join(root, 'briefs', 'other.notes.md'), 'PR_TITLE: x\n');
    await fs.symlink(path.join(root, 'briefs', 'other.notes.md'), path.join(root, 'briefs', 'lane-a.notes.md'));
    const linked = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(linked.units[0]!.briefFiles).toBe(null);
    expect(linked.units[0]!.reviewed).toBe(null);
    await fs.unlink(path.join(root, 'briefs', 'lane-a.notes.md'));
    await fs.mkdir(path.join(root, 'briefs', 'lane-a.notes.md'));
    const directory = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(directory.units[0]!.briefFiles).toBe(null);
    await fs.rmdir(path.join(root, 'briefs', 'lane-a.notes.md'));
    await fs.writeFile(path.join(root, 'briefs', 'lane-a.notes.md'), 'x'.repeat(65_537));
    const oversized = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(oversized.units[0]!.briefFiles).toBe(null);
    await fs.writeFile(path.join(root, 'day-state.md'), 'y'.repeat(8_193));
    const oversizedDay = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(oversizedDay.dayState).toBe(null);
  });

  it('refuses non-UTF-8 bytes and NUL bytes at the boundary', async () => {
    await fs.mkdir(path.join(root, 'briefs'), { recursive: true });
    await fs.writeFile(path.join(root, 'briefs', 'lane-a.dispatch.md'), DISPATCH);
    await fs.writeFile(path.join(root, 'briefs', 'lane-a.notes.md'), Buffer.from([0xff, 0xfe, 0x41]));
    const invalid = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(invalid.units[0]!.title).toBe(null);
    expect(invalid.units[0]!.briefFiles).toBe(null);
    await fs.writeFile(path.join(root, 'briefs', 'lane-a.notes.md'), Buffer.from('PR_TITLE: a\0b\n'));
    const nul = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(nul.units[0]!.title).toBe(null);
  });

  it('reads a blank dependency or owned list as unknown, never as none', async () => {
    const read = async (notes: string) => {
      await writeBriefs('lane-a', DISPATCH, notes);
      const facts = await readUnitFacts({
        dir: root, lanes: [laneOf({ lane: 'lane-a' }), laneOf({ lane: 'lane-b' })], approvedOrders: [], openPullRequestFiles: [], sha256: sha256Of,
      });
      return facts.units[0]!;
    };
    for (const blank of ['', ' ', ',', ' , ,', 'none,', ',none', 'none,,none']) {
      const unit = await read(notesText({ depends: blank, owned: blank }));
      expect(unit.dependenciesMerged).toBe(null);
      expect(unit.pathsFree).toBe(null);
    }
    expect((await read('DEPENDS: none\nDEPENDS:\n')).dependenciesMerged).toBe(null);
    expect((await read('DEPENDS: none\nOWNED: packages/a\n'))).toMatchObject({ dependenciesMerged: true, pathsFree: true });
    for (const owned of ['/', '//', '/packages/a', 'packages//a', './packages/a', 'packages/../a', '..', 'packages/a, /']) {
      expect((await read(notesText({ owned }))).pathsFree).toBe(null);
    }
    // CR and CRLF endings hide no line.
    expect((await read('DEPENDS: lane-b\r\nDEPENDS: none\n')).dependenciesMerged).toBe(false);
    expect((await read('OWNED: packages/a\rOWNED: packages/b\n')).pathsFree).toBe(null);
  });

  it('reads an owned folder with a trailing slash as that folder', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ owned: 'packages/a/' }));
    const facts = await readUnitFacts({
      dir: root, lanes: [laneOf({ lane: 'lane-a' })], approvedOrders: [], openPullRequestFiles: ['packages/a/x.ts'], sha256: sha256Of,
    });
    expect(facts.units[0]!.pathsFree).toBe(false);
  });

  it('reads a receipt with a malformed hash as unknown', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ depends: 'none' }));
    const good = 'a'.repeat(64);
    for (const [brief, notes, expected] of [['x', good, null], [good, 'A'.repeat(64), null], [good, good, false]] as const) {
      await receiptFor('lane-a', ['Lane: lane-a', 'Verdict: PASS', `Brief-SHA256: ${brief}`, `Notes-SHA256: ${notes}`]);
      const facts = await readUnitFacts({ ...EMPTY_INPUT, dir: root, lanes: [laneOf({ lane: 'lane-a' })], sha256: sha256Of });
      expect(facts.units[0]!.reviewed).toBe(expected);
    }
  });

  it('refuses a named pipe without waiting for a writer', async () => {
    await writeBriefs('lane-a', DISPATCH, null);
    execFileSync('mkfifo', [path.join(root, 'briefs', 'lane-a.notes.md')]);
    const facts = await readUnitFacts({ ...EMPTY_INPUT, dir: root, lanes: [laneOf({ lane: 'lane-a' })], sha256: sha256Of });
    expect(facts.units[0]).toMatchObject({ briefFiles: null, dependenciesMerged: null });
  });

  it('ignores unknown and reserved notes keys and refuses them in a receipt', async () => {
    await writeBriefs(
      'lane-a',
      DISPATCH,
      notesText({ title: 'One unit works', tier: '1', depends: 'none', owned: 'packages/a', extra: 'GATE: yarn lint\nCONSTRUCTOR: x\n__proto__: y\n' }),
    );
    const notes = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a', planTier: 1 })],
      sha256: sha256Of,
    });
    expect(notes.units[0]!.title).toBe('One unit works');
    expect(notes.units[0]!.tierText).toBe('1');
    const freed = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a', planTier: 1 })],
      approvedOrders: [],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(freed.units[0]!.pathsFree).toBe(true);
    await receiptFor('lane-a', ['Lane: lane-a', 'Verdict: PASS', '__proto__: z']);
    const receipt = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(receipt.units[0]!.reviewed).toBe(null);
  });

  it('reads repeated notes keys as unknown and unblocks paths only from known facts', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ tier: '1', extra: 'TIER: 2\nOWNED: packages/a\n' }));
    const facts = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    const unit = facts.units[0]!;
    expect(unit.tierText).toBe(null);
    expect(unit.pathsFree).toBe(null);
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'A', extra: 'PR_TITLE: B\n' }));
    const repeatedTitle = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(repeatedTitle.units[0]!.title).toBe(null);
  });

  it('reads an unhashable receipt as unknown and keeps input facts when the directory fails', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ tier: '1', depends: 'lane-b', owned: 'packages/a' }));
    await fs.mkdir(path.join(root, 'fable-receipts'), { recursive: true });
    await fs.writeFile(path.join(root, 'fable-receipts', 'lane-a.receipt'), 'Lane: lane-a\nVerdict: PASS\n');
    const missingHash = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(missingHash.units[0]!.reviewed).toBe(null);
    const throwing = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' }), laneOf({ lane: 'lane-b', merged: true })],
      approvedOrders: [{ id: 'wo-fleet-v2-lane-a-001', ownedPaths: ['packages/a'] }],
      openPullRequestFiles: null,
      sha256: () => {
        throw new Error('refused');
      },
    });
    expect(throwing.units[0]!.reviewed).toBe(null);
    expect(throwing.units[0]!.dependenciesMerged).toBe(true);
    expect(throwing.units[0]!.approvedOrder).toBe(true);
  });

  it('reads paths as blocked by an open pull request file and unknown sources as unknown', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ tier: '1', depends: 'none', owned: 'packages/a' }));
    const blocked = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      approvedOrders: [],
      openPullRequestFiles: ['packages/a/file.ts'],
      sha256: sha256Of,
    });
    expect(blocked.units[0]!.pathsFree).toBe(false);
    const folder = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      approvedOrders: [],
      openPullRequestFiles: ['packages/a'],
      sha256: sha256Of,
    });
    expect(folder.units[0]!.pathsFree).toBe(false);
    const unknownOrders = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      approvedOrders: null,
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(unknownOrders.units[0]!.approvedOrder).toBe(null);
    expect(unknownOrders.units[0]!.pathsFree).toBe(null);
    const unknownPaths = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      approvedOrders: [{ id: 'wo-fleet-v2-lane-a-001', ownedPaths: null }],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(unknownPaths.units[0]!.pathsFree).toBe(null);
    await writeBriefs('lane-a', DISPATCH, notesText({ tier: '1', depends: 'none' }));
    const noOwned = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      approvedOrders: [],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(noOwned.units[0]!.pathsFree).toBe(null);
  });

  it('refuses symlinked briefs and fable-receipts directories', async () => {
    const outsideBriefs = path.join(root, 'outside-briefs');
    await fs.mkdir(outsideBriefs);
    await fs.writeFile(path.join(outsideBriefs, 'lane-a.dispatch.md'), DISPATCH);
    await fs.writeFile(path.join(outsideBriefs, 'lane-a.notes.md'), notesText({ title: 'Escaped', tier: '1' }));
    await fs.symlink(outsideBriefs, path.join(root, 'briefs'), 'dir');
    const linkedBriefs = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(linkedBriefs.units[0]!.title).toBe(null);
    expect(linkedBriefs.units[0]!.briefFiles).toBe(null);
    expect(linkedBriefs.units[0]!.held).toBe(null);
    await fs.unlink(path.join(root, 'briefs'));
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'Own', tier: '1' }));
    const outsideReceipts = path.join(root, 'outside-receipts');
    await fs.mkdir(outsideReceipts);
    const brief = await fs.readFile(path.join(root, 'briefs', 'lane-a.dispatch.md'));
    const notes = await fs.readFile(path.join(root, 'briefs', 'lane-a.notes.md'));
    await fs.writeFile(
      path.join(outsideReceipts, 'lane-a.receipt'),
      [
        'Lane: lane-a',
        'Verdict: PASS',
        `Brief-SHA256: ${sha256Of(brief)}`,
        `Notes-SHA256: ${sha256Of(notes)}`,
        '',
      ].join('\n'),
    );
    await fs.symlink(outsideReceipts, path.join(root, 'fable-receipts'), 'dir');
    const linkedReceipts = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(linkedReceipts.units[0]!.reviewed).toBe(null);
    expect(linkedReceipts.units[0]!.title).toBe('Own');
  });

  it('keeps reading the checked brief folder when it is swapped for a link', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'First', tier: '1' }));
    await writeBriefs('lane-b', DISPATCH, notesText({ title: 'Second', tier: '1' }));
    await receiptWithHashes('lane-a');
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'lane-b.dispatch.md'), DISPATCH);
    await fs.writeFile(path.join(outside, 'lane-b.notes.md'), notesText({ title: 'Escaped', tier: '1' }));
    const outsideBrief = await fs.readFile(path.join(outside, 'lane-b.dispatch.md'));
    const outsideNotes = await fs.readFile(path.join(outside, 'lane-b.notes.md'));
    const outsideReceipts = path.join(root, 'outside-receipts');
    await fs.mkdir(outsideReceipts);
    await fs.writeFile(
      path.join(outsideReceipts, 'lane-b.receipt'),
      [
        'Lane: lane-b',
        'Verdict: PASS',
        `Brief-SHA256: ${sha256Of(outsideBrief)}`,
        `Notes-SHA256: ${sha256Of(outsideNotes)}`,
        '',
      ].join('\n'),
    );
    let swapped = false;
    const facts = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' }), laneOf({ lane: 'lane-b' })],
      approvedOrders: [],
      openPullRequestFiles: [],
      sha256: (bytes) => {
        // The first digest of the call lands between the checked folders and the
        // later reads: both folders are replaced by links to outside copies.
        if (!swapped) {
          swapped = true;
          renameSync(path.join(root, 'briefs'), path.join(root, 'briefs-moved'));
          symlinkSync(outside, path.join(root, 'briefs'), 'dir');
          renameSync(path.join(root, 'fable-receipts'), path.join(root, 'receipts-moved'));
          symlinkSync(outsideReceipts, path.join(root, 'fable-receipts'), 'dir');
        }
        return sha256Of(bytes);
      },
    });
    expect(swapped).toBe(true);
    const second = facts.units[1]!;
    expect(second.title).toBe('Second');
    expect(second.briefFiles).toBe(true);
    expect(second.reviewed).toBe(false);
  });

  it('keeps reading the checked tick directory when it is swapped for a link', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'First', tier: '1' }));
    await writeBriefs('lane-b', DISPATCH, notesText({ title: 'Second', tier: '1' }));
    await receiptWithHashes('lane-a');
    const outside = path.join(root, 'outside');
    await fs.mkdir(path.join(outside, 'briefs'), { recursive: true });
    await fs.writeFile(path.join(outside, 'briefs', 'lane-b.dispatch.md'), DISPATCH);
    await fs.writeFile(path.join(outside, 'briefs', 'lane-b.notes.md'), notesText({ title: 'Escaped', tier: '1' }));
    let swapped = false;
    const facts = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' }), laneOf({ lane: 'lane-b' })],
      approvedOrders: [],
      openPullRequestFiles: [],
      sha256: (bytes) => {
        // The tick directory itself is replaced by a link after it was checked.
        if (!swapped) {
          swapped = true;
          renameSync(root, movedRoot());
          symlinkSync(path.join(movedRoot(), 'outside'), root, 'dir');
        }
        return sha256Of(bytes);
      },
    });
    expect(swapped).toBe(true);
    expect(facts.units[1]!.title).toBe('Second');
    expect(facts.units[1]!.briefFiles).toBe(true);
  });

  it('lists held and hold markers and keeps unit order', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ tier: '1' }));
    await writeBriefs('lane-b', DISPATCH, notesText({ tier: '1' }));
    await fs.writeFile(path.join(root, 'briefs', 'lane-a.HELD'), '');
    await fs.writeFile(path.join(root, 'briefs', 'lane-b.HOLD-review'), '');
    const facts = await readUnitFacts({
      ...EMPTY_INPUT,
      dir: root,
      lanes: [laneOf({ lane: 'lane-b' }), laneOf({ lane: 'lane-a' })],
      sha256: sha256Of,
    });
    expect(facts.units.map((unit) => unit.lane)).toEqual(['lane-b', 'lane-a']);
    expect(facts.units[0]!.held).toBe(true);
    expect(facts.units[1]!.held).toBe(true);
  });

  it('reads held as true at 65536 brief entries and null once the brief folder exceeds 65536 entries', async () => {
    const briefs = path.join(root, 'briefs');
    await fs.mkdir(briefs);
    await fs.writeFile(path.join(briefs, 'lane-a.dispatch.md'), DISPATCH);
    await fs.writeFile(path.join(briefs, 'lane-a.notes.md'), notesText({ tier: '1' }));
    await fs.writeFile(path.join(briefs, 'lane-a.HELD'), '');
    const input = { ...EMPTY_INPUT, dir: root, lanes: [laneOf({ lane: 'lane-a' })], sha256: sha256Of };
    listing.total = 65_536;
    const atCap = await readUnitFacts(input);
    expect(listing.listed).toBe(65_536);
    expect(atCap.units[0]!.held).toBe(true);
    expect(atCap.units[0]!.briefFiles).toBe(true);
    listing.total = 70_000;
    const overCap = await readUnitFacts(input);
    // The first entry over the cap ends the listing.
    expect(listing.listed).toBe(65_537);
    expect(overCap.units[0]!.held).toBe(null);
    expect(overCap.units[0]!.briefFiles).toBe(true);
  });

  it('separates briefs, receipts, dependencies, and orders when two plans share a lane id', async () => {
    const flatBriefs = path.join(root, 'briefs');
    const flatReceipts = path.join(root, 'fable-receipts');
    await fs.mkdir(flatBriefs, { recursive: true });
    await fs.mkdir(flatReceipts, { recursive: true });
    await fs.writeFile(path.join(flatBriefs, 'lane-shared.dispatch.md'), DISPATCH);
    await fs.writeFile(path.join(flatBriefs, 'lane-shared.notes.md'), notesText({ title: 'Decoy flat title', tier: '0', depends: 'none' }));
    await fs.writeFile(path.join(flatBriefs, 'lane-shared.HELD'), '');
    await fs.writeFile(path.join(flatReceipts, 'lane-shared.receipt'), 'not a valid receipt\n');

    const scopeA = { projectId: 'proj-a', planId: 'plan-1' };
    const scopeB = { projectId: 'proj-b', planId: 'plan-2' };
    const dispatchA = '# Plan A dispatch\n';
    const dispatchB = '# Plan B dispatch\n';
    const notesA = notesText({ title: 'Plan A title', tier: '1', depends: 'lane-dep', owned: 'packages/a' });
    const notesB = notesText({ title: 'Plan B title', tier: '2', depends: 'lane-dep', owned: 'packages/b' });
    const briefsA = path.join(flatBriefs, scopeA.projectId, scopeA.planId);
    const briefsB = path.join(flatBriefs, scopeB.projectId, scopeB.planId);
    const receiptsA = path.join(flatReceipts, scopeA.projectId, scopeA.planId);
    const receiptsB = path.join(flatReceipts, scopeB.projectId, scopeB.planId);
    await fs.mkdir(briefsA, { recursive: true });
    await fs.mkdir(briefsB, { recursive: true });
    await fs.mkdir(receiptsA, { recursive: true });
    await fs.mkdir(receiptsB, { recursive: true });
    await fs.writeFile(path.join(briefsA, 'lane-shared.dispatch.md'), dispatchA);
    await fs.writeFile(path.join(briefsA, 'lane-shared.notes.md'), notesA);
    await fs.writeFile(path.join(briefsA, 'lane-shared.HELD'), '');
    await fs.writeFile(path.join(briefsA, 'lane-dep.dispatch.md'), dispatchA);
    await fs.writeFile(path.join(briefsA, 'lane-dep.notes.md'), notesText({ title: 'Plan A dependency', tier: '1', depends: 'none' }));
    await fs.writeFile(path.join(briefsB, 'lane-shared.dispatch.md'), dispatchB);
    await fs.writeFile(path.join(briefsB, 'lane-shared.notes.md'), notesB);
    await fs.writeFile(path.join(briefsB, 'lane-dep.dispatch.md'), dispatchB);
    await fs.writeFile(path.join(briefsB, 'lane-dep.notes.md'), notesText({ title: 'Plan B dependency', tier: '2', depends: 'none' }));
    await fs.writeFile(
      path.join(receiptsB, 'lane-shared.receipt'),
      [
        'Lane: lane-shared',
        'Verdict: PASS',
        `Brief-SHA256: ${sha256Of(Buffer.from(dispatchB))}`,
        `Notes-SHA256: ${sha256Of(Buffer.from(notesB))}`,
        '',
      ].join('\n'),
    );
    await fs.writeFile(path.join(root, 'day-state.md'), '# Scoped day\n');

    const lanes = [
      { ...scopeA, lane: 'lane-shared', planTier: 1 as const, merged: false },
      { ...scopeB, lane: 'lane-shared', planTier: 2 as const, merged: false },
      { ...scopeA, lane: 'lane-dep', planTier: 1 as const, merged: false },
      { ...scopeB, lane: 'lane-dep', planTier: 2 as const, merged: true },
    ];
    const orders = [
      {
        id: 'wo-fleet-v2-lane-shared-001',
        ownedPaths: ['packages/b-order'],
        planRef: { ...scopeB, laneId: 'lane-shared' },
      },
      {
        id: 'wo-fleet-v2-lane-dep-001',
        ownedPaths: ['packages/dep'],
        planRef: { ...scopeA, laneId: 'lane-dep' },
      },
    ];
    const facts = await readUnitFacts({
      dir: root,
      lanes,
      approvedOrders: orders,
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(facts.dayState).toBe('# Scoped day\n');
    expect(facts.units).toHaveLength(4);
    const [a, b, aDep, bDep] = facts.units;
    expect(a!.projectId).toBe(scopeA.projectId);
    expect(a!.planId).toBe(scopeA.planId);
    expect(a!.title).toBe('Plan A title');
    expect(a!.tierText).toBe('1');
    expect(a!.tier2).toBe(false);
    expect(a!.briefFiles).toBe(true);
    expect(a!.held).toBe(true);
    expect(a!.reviewed).toBe(false);
    expect(a!.dependenciesMerged).toBe(false);
    expect(a!.approvedOrder).toBe(false);
    expect(a!.pathsFree).toBe(true);
    expect(b!.projectId).toBe(scopeB.projectId);
    expect(b!.planId).toBe(scopeB.planId);
    expect(b!.title).toBe('Plan B title');
    expect(b!.tierText).toBe('2');
    expect(b!.tier2).toBe(true);
    expect(b!.briefFiles).toBe(true);
    expect(b!.held).toBe(false);
    expect(b!.reviewed).toBe(true);
    expect(b!.dependenciesMerged).toBe(true);
    expect(b!.approvedOrder).toBe(true);
    expect(b!.pathsFree).toBe(true);
    expect(aDep!.dependenciesMerged).toBe(true);
    expect(bDep!.merged).toBe(true);

    // An order without a planRef cannot name either of the colliding lanes.
    const ambiguous = await readUnitFacts({
      dir: root,
      lanes,
      approvedOrders: [{ id: 'wo-fleet-v2-lane-shared-002', ownedPaths: ['packages/a'] }],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(ambiguous.units[0]!.approvedOrder).toBe(null);
    expect(ambiguous.units[0]!.pathsFree).toBe(null);
    expect(ambiguous.units[1]!.approvedOrder).toBe(null);
    expect(ambiguous.units[1]!.pathsFree).toBe(null);

    // With no scoped folder, a shared lane never falls back to a flat brief or hold.
    await fs.rm(briefsA, { recursive: true, force: true });
    await fs.rm(briefsB, { recursive: true, force: true });
    await fs.rm(receiptsA, { recursive: true, force: true });
    await fs.rm(receiptsB, { recursive: true, force: true });
    await fs.writeFile(path.join(flatBriefs, 'lane-unique.dispatch.md'), DISPATCH);
    await fs.writeFile(path.join(flatBriefs, 'lane-unique.notes.md'), notesText({ title: 'Flat unique title', tier: '1' }));
    const noScoped = await readUnitFacts({
      dir: root,
      lanes: [
        { ...scopeA, lane: 'lane-shared', planTier: 1, merged: false },
        { ...scopeB, lane: 'lane-shared', planTier: 2, merged: false },
        { ...scopeA, lane: 'lane-unique', planTier: 1, merged: false },
      ],
      approvedOrders: [],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(noScoped.units[0]!.briefFiles).toBe(null);
    expect(noScoped.units[0]!.held).toBe(null);
    expect(noScoped.units[0]!.reviewed).toBe(null);
    expect(noScoped.units[0]!.title).toBe(null);
    expect(noScoped.units[0]!.tierText).toBe(null);
    expect(noScoped.units[1]!.briefFiles).toBe(null);
    expect(noScoped.units[1]!.title).toBe(null);
    expect(noScoped.units[2]!.title).toBe('Flat unique title');

    // A clean flat folder reads against missing, never against the decoy files.
    await fs.rm(path.join(flatBriefs, 'lane-shared.dispatch.md'));
    await fs.rm(path.join(flatBriefs, 'lane-shared.notes.md'));
    await fs.rm(path.join(flatBriefs, 'lane-shared.HELD'));
    await fs.rm(path.join(flatReceipts, 'lane-shared.receipt'));
    const cleanFlat = await readUnitFacts({
      dir: root,
      lanes: [
        { ...scopeA, lane: 'lane-shared', planTier: 1, merged: false },
        { ...scopeB, lane: 'lane-shared', planTier: 2, merged: false },
      ],
      approvedOrders: [],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(cleanFlat.units[0]!.briefFiles).toBe(false);
    expect(cleanFlat.units[0]!.reviewed).toBe(false);
    expect(cleanFlat.units[0]!.held).toBe(null);
    expect(cleanFlat.units[0]!.title).toBe(null);
    expect(cleanFlat.units[1]!.briefFiles).toBe(false);
  });

  it('attributes an order by its exact plan reference even when its id lacks the lane prefix', async () => {
    const scope = { projectId: 'proj-a', planId: 'plan-1' };
    const scopedBriefs = path.join(root, 'briefs', scope.projectId, scope.planId);
    await fs.mkdir(scopedBriefs, { recursive: true });
    await fs.writeFile(path.join(scopedBriefs, 'lane-shared.dispatch.md'), DISPATCH);
    await fs.writeFile(
      path.join(scopedBriefs, 'lane-shared.notes.md'),
      notesText({ title: 'Scoped title', tier: '1', depends: 'none', owned: 'packages/a' }),
    );
    const facts = await readUnitFacts({
      dir: root,
      lanes: [{ ...scope, lane: 'lane-shared', planTier: 1, merged: false }],
      approvedOrders: [
        {
          id: 'wo-unrelated-id-001',
          ownedPaths: ['packages/b'],
          planRef: { ...scope, laneId: 'lane-shared' },
        },
      ],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(facts.units).toHaveLength(1);
    expect(facts.units[0]!.approvedOrder).toBe(true);
    expect(facts.units[0]!.pathsFree).toBe(true);
  });

  it('does not give an order of a longer shared lane name to a shorter unique lane', async () => {
    const scopeA = { projectId: 'proj-a', planId: 'plan-1' };
    const scopeB = { projectId: 'proj-b', planId: 'plan-2' };
    await writeBriefs('lane', DISPATCH, notesText({ tier: '1', depends: 'none', owned: 'packages/a, packages/b' }));
    const facts = await readUnitFacts({
      dir: root,
      lanes: [
        laneOf({ lane: 'lane' }),
        { ...scopeA, lane: 'lane-2', planTier: 1, merged: false },
        { ...scopeB, lane: 'lane-2', planTier: 1, merged: false },
      ],
      approvedOrders: [{ id: 'wo-fleet-v2-lane-2-001', ownedPaths: ['packages/b/sub'] }],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(facts.units[0]!.approvedOrder).toBe(false);
    expect(facts.units[0]!.pathsFree).toBe(false);
    expect(facts.units[1]!.approvedOrder).toBe(null);
    expect(facts.units[1]!.pathsFree).toBe(null);
    expect(facts.units[2]!.approvedOrder).toBe(null);
    expect(facts.units[2]!.pathsFree).toBe(null);
  });

  it('does not call a shared short lane name ambiguous for an order of a longer lane name', async () => {
    const scopeA = { projectId: 'proj-a', planId: 'plan-1' };
    const scopeB = { projectId: 'proj-b', planId: 'plan-2' };
    const notes = notesText({ tier: '1', depends: 'none', owned: 'packages/a' });
    await writeScopedBriefs(scopeA, 'lane', notes);
    await writeScopedBriefs(scopeB, 'lane', notes);
    await writeBriefs('lane-2', DISPATCH, notesText({ tier: '1', depends: 'none', owned: 'packages/c' }));
    const facts = await readUnitFacts({
      dir: root,
      lanes: [
        { ...scopeA, lane: 'lane', planTier: 1, merged: false },
        { ...scopeB, lane: 'lane', planTier: 1, merged: false },
        laneOf({ lane: 'lane-2' }),
      ],
      approvedOrders: [{ id: 'wo-fleet-v2-lane-2-001', ownedPaths: ['packages/c/sub'] }],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(facts.units[0]!.approvedOrder).toBe(false);
    expect(facts.units[0]!.pathsFree).toBe(true);
    expect(facts.units[1]!.approvedOrder).toBe(false);
    expect(facts.units[1]!.pathsFree).toBe(true);
    expect(facts.units[2]!.approvedOrder).toBe(true);
    expect(facts.units[2]!.pathsFree).toBe(true);
  });

  it('keeps a shared lane name ambiguous for an order without a plan reference', async () => {
    const scopeA = { projectId: 'proj-a', planId: 'plan-1' };
    const scopeB = { projectId: 'proj-b', planId: 'plan-2' };
    const notes = notesText({ tier: '1', depends: 'none', owned: 'packages/a' });
    await writeScopedBriefs(scopeA, 'lane', notes);
    await writeScopedBriefs(scopeB, 'lane', notes);
    const facts = await readUnitFacts({
      dir: root,
      lanes: [
        { ...scopeA, lane: 'lane', planTier: 1, merged: false },
        { ...scopeB, lane: 'lane', planTier: 1, merged: false },
      ],
      approvedOrders: [{ id: 'wo-fleet-v2-lane-001', ownedPaths: ['packages/b'] }],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(facts.units[0]!.approvedOrder).toBe(null);
    expect(facts.units[0]!.pathsFree).toBe(null);
    expect(facts.units[1]!.approvedOrder).toBe(null);
    expect(facts.units[1]!.pathsFree).toBe(null);
  });

  it('keeps an order without a plan reference ambiguous when lane names differ only in case', async () => {
    const scopeA = { projectId: 'proj-a', planId: 'plan-1' };
    const scopeB = { projectId: 'proj-b', planId: 'plan-2' };
    const notes = notesText({ tier: '1', depends: 'none', owned: 'packages/a' });
    await writeScopedBriefs(scopeA, 'lane-a', notes);
    await writeScopedBriefs(scopeB, 'LANE-A', notes);
    const facts = await readUnitFacts({
      dir: root,
      lanes: [
        { ...scopeA, lane: 'lane-a', planTier: 1, merged: false },
        { ...scopeB, lane: 'LANE-A', planTier: 1, merged: false },
      ],
      approvedOrders: [{ id: 'wo-fleet-v2-lane-a-001', ownedPaths: ['packages/b'] }],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(facts.units[0]!.briefFiles).toBe(true);
    expect(facts.units[1]!.briefFiles).toBe(true);
    expect(facts.units[0]!.approvedOrder).toBeNull();
    expect(facts.units[0]!.pathsFree).toBeNull();
    expect(facts.units[1]!.approvedOrder).toBeNull();
    expect(facts.units[1]!.pathsFree).toBeNull();
  });

  it('reads malformed approved orders as unknown facts', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'Readable unit', tier: '1', depends: 'none', owned: 'packages/a' }));
    const malformed: readonly unknown[] = [
      { id: 42, ownedPaths: ['packages/b'] },
      null,
      { id: 'wo-fleet-v2-lane-a-001', ownedPaths: 'packages/b' },
      { id: 'wo-fleet-v2-lane-a-001', ownedPaths: ['packages/b'], planRef: { projectId: 'proj-a', planId: 3, laneId: 'lane-a' } },
    ];
    for (const order of malformed) {
      const facts = await readUnitFacts({
        dir: root,
        lanes: [laneOf({ lane: 'lane-a' })],
        approvedOrders: [order] as unknown as readonly OrchestratorUnitFactsOrder[],
        openPullRequestFiles: [],
        sha256: sha256Of,
      });
      expect(facts.units[0]!.title).toBe('Readable unit');
      expect(facts.units[0]!.approvedOrder).toBe(null);
      expect(facts.units[0]!.pathsFree).toBe(null);
    }
  });

  it('reads a sparse approved-orders list as unknown facts', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'Readable unit', tier: '1', depends: 'none', owned: 'packages/a' }));
    const sparse: unknown[] = [];
    sparse[1] = { id: 'wo-fleet-v2-lane-a-001', ownedPaths: ['packages/b'] };
    const facts = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      approvedOrders: sparse as unknown as readonly OrchestratorUnitFactsOrder[],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(facts.units[0]!.title).toBe('Readable unit');
    expect(facts.units[0]!.approvedOrder).toBe(null);
    expect(facts.units[0]!.pathsFree).toBe(null);
  });

  it('reads an order whose fields throw as unknown facts', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'Readable unit', tier: '1', depends: 'none', owned: 'packages/a' }));
    const throwing = {
      get id(): string {
        throw new Error('unreadable');
      },
      ownedPaths: ['packages/b'],
    };
    const facts = await readUnitFacts({
      dir: root,
      lanes: [laneOf({ lane: 'lane-a' })],
      approvedOrders: [throwing],
      openPullRequestFiles: [],
      sha256: sha256Of,
    });
    expect(facts.units[0]!.approvedOrder).toBe(null);
    expect(facts.units[0]!.pathsFree).toBe(null);
  });

  it('reads an order without comparable owned paths as unknown facts', async () => {
    await writeBriefs('lane-a', DISPATCH, notesText({ title: 'Readable unit', tier: '1', depends: 'none', owned: 'packages/a' }));
    const sparsePaths: unknown[] = [];
    sparsePaths[1] = 'packages/b';
    const unusable: readonly unknown[] = [
      { id: 'wo-fleet-v2-lane-a-001', ownedPaths: [] },
      { id: 'wo-fleet-v2-lane-a-001', ownedPaths: ['../outside'] },
      { id: 'wo-fleet-v2-lane-a-001', ownedPaths: ['packages/a/../b'] },
      { id: 'wo-fleet-v2-lane-a-001', ownedPaths: sparsePaths },
    ];
    for (const order of unusable) {
      const facts = await readUnitFacts({
        dir: root,
        lanes: [laneOf({ lane: 'lane-a' })],
        approvedOrders: [order] as unknown as readonly OrchestratorUnitFactsOrder[],
        openPullRequestFiles: [],
        sha256: sha256Of,
      });
      expect(facts.units[0]!.title).toBe('Readable unit');
      expect(facts.units[0]!.approvedOrder).toBe(null);
      expect(facts.units[0]!.pathsFree).toBe(null);
    }
  });
});
