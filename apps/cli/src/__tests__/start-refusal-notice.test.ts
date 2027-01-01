// The notice of a start refused for its brief: every answer of a start, for a refused, a good and an unknown brief.
import { AttemptArtifactAdapter, startBriefRefusal, type StartIncompleteReasonCode, type StartLaneRunResult } from '@fleet/work-execution';
import { beforeEach, describe, expect, it } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { noteStartRefusal } from '../start-refusal-notice.js';
import { seedProfile } from './capability-grant-fixture.js';

type Answer<O> = Extract<StartLaneRunResult, { outcome: O }>;
type NoCapacity = NonNullable<Answer<'no-capacity'>['reason']> | 'none';

/** `brief`: the code is given for a brief, and is final when the brief is refused again without a host. `passes`: never. */
const REFUSED: Record<Answer<'refused'>['reason'], 'brief' | 'passes'> = {
  'no-acceptance-spec': 'brief', 'pr-notes-missing': 'brief',
  'invalid-request': 'passes', 'work-order-missing': 'passes', 'work-order-not-open': 'passes', 'run-active-for-work-order': 'passes',
  'project-not-active': 'passes', 'no-seat-plan': 'passes', 'no-first-pass-seat': 'passes', 'no-active-seat': 'passes',
  'free-seats-not-allowed-for-project': 'passes', 'run-exists': 'passes', 'no-host': 'passes', 'no-review-route': 'passes',
  'no-project-host': 'passes', 'reserve-refused': 'passes', 'base-branch-missing': 'passes', 'unsupported-base-branch': 'passes',
  'attempt-unreadable': 'passes', halted: 'passes', 'lane-repository-not-built': 'passes', 'branch-not-conductor': 'passes',
  'branch-held': 'passes', 'head-mismatch': 'passes', 'worktree-dirty': 'passes', 'handover-unreadable': 'passes',
  'handover-secret-shaped': 'passes', 'no-fix-seat': 'passes', 'idempotency-conflict': 'passes',
};
const INCOMPLETE: Record<StartIncompleteReasonCode | 'no-first-pass-seat', 'brief' | 'passes'> = {
  'brief-rejected': 'brief', 'brief-acceptance-spec-shell': 'brief',
  'worktree-path-exists-other': 'passes', 'worktree-branch-exists-other': 'passes', 'worktree-git-refused': 'passes',
  'worktree-unknown': 'passes', 'worktree-clone-config-untrusted': 'passes', 'base-tip-unknown': 'passes', 'no-clone-on-host': 'passes',
  'attempt-differs': 'passes', 'attempt-save-failed': 'passes', 'run-exists': 'passes', 'work-order-closed': 'passes',
  'reservation-incomplete': 'passes', 'attempt-incomplete': 'passes', 'journal-unknown': 'passes', 'no-first-pass-seat': 'passes',
};
const NO_CAPACITY: Record<NoCapacity, 'passes'> = { none: 'passes', 'dependency-pending': 'passes', 'path-overlap': 'passes', 'base-red': 'passes' };

const ids = { runId: 'run-1', attemptId: 'attempt-1' };
const incomplete = (reason: string): StartLaneRunResult => ({ outcome: 'incomplete', ...ids, step: 'brief', reason });
const ANSWERS: readonly (readonly [StartLaneRunResult, 'brief' | 'passes' | 'started'])[] = [
  [{ outcome: 'started', ...ids, hostName: 'host-1', worktreePath: '/tmp/example' }, 'started'],
  ...Object.entries(REFUSED).map(([reason, kind]) => [{ outcome: 'refused', reason } as StartLaneRunResult, kind] as const),
  ...Object.entries(NO_CAPACITY).map(([reason, kind]) => [{ outcome: 'no-capacity', ...(reason === 'none' ? {} : { reason }) } as StartLaneRunResult, kind] as const),
  ...Object.entries(INCOMPLETE).flatMap(([code, kind]) => [[incomplete(code), kind], [incomplete(`${code}: a detail`), kind]] as const),
];

const GOOD = {
  projectId: 'proj-1', taskId: 'task-1', laneId: 'lane-1', repository: 'repo-1', baseCommit: 'a'.repeat(40), policyRevision: 'pol-1',
  modelAssignment: { model: 'model-1', variant: 'default', fallbackModel: 'model-2', seatTool: 'opencode' },
  seatPlan: { version: 1, 'first-pass': [{ id: 'fp-1', model: 'model-1', tool: 'opencode' }], fix: [{ id: 'fx-1', model: 'model-1', tool: 'opencode' }], review: [] },
  independentReviewer: 'reviewer-1', ownedPaths: ['src'], allowedPathPrefixes: ['src'], permissions: [], acceptanceChecks: ['check-a'],
  acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['yarn', 'test'] }] },
  stepLimit: 40, timeLimitSeconds: 2700, resourceBounds: {}, expectedArtifacts: [], ownerDecisionReferences: [], contextDecisions: [],
  prNotes: { hardToUndo: 'None', assumptions: 'None', challengeThis: 'None' },
};
const TWICE = { acceptanceChecks: ['check-a', 'check-a'] };
const TWICE_REASON = 'brief-rejected: acceptanceChecks must be distinct names';

describe('noteStartRefusal', () => {
  let runtime: FleetCliRuntime;

  beforeEach(async () => {
    runtime = createFleetCliRuntime({});
    await seedProfile(runtime, {
      projectId: 'proj-1', displayName: 'Example', repository: 'https://example.com/other.git', designatedDispatcherHost: 'host-1',
      policyRevision: 'pol-1', maxConcurrentLanes: 2, runnerCapabilities: {},
    });
  });

  const note = (workOrderId: string, over: object, result: StartLaneRunResult) =>
    noteStartRefusal(runtime, { ...GOOD, workOrderId, ...over } as never, result);
  const shown = async (workOrderId: string) => {
    const { items } = await runtime.coordination.listAttentionItems.listAttentionItems({ kind: 'start-refused' });
    const item = items.find((entry) => entry.item.workOrderId === workOrderId)?.item;
    return item === undefined ? 'none' : `${item.state}: ${item.summary}`;
  };
  const raise = (workOrderId: string, projectId: string) =>
    runtime.coordination.recordAttentionItem.recordAttentionItem(
      { projectId, kind: 'start-refused', subject: { kind: 'work-order', ref: workOrderId }, workOrderId, summary: 'earlier' }, 'conductor',
    );

  it('records, keeps or closes the notice for every answer of a start, by the brief alone', async () => {
    let n = 0;
    for (const [answer, kind] of ANSWERS) {
      for (const brief of ['refused', 'good', 'unknown'] as const) {
        for (const before of ['none', 'open: earlier']) {
          const id = `wo-${(n += 1)}`;
          const over = { ...(brief === 'refused' ? TWICE : {}), projectId: brief === 'unknown' ? 'proj-2' : 'proj-1' };
          if (before !== 'none') await raise(id, over.projectId);
          expect(await note(id, over, answer)).toBe('done');
          const label = `${JSON.stringify(answer)}, brief ${brief}, before ${before}`;
          if (kind === 'started' || brief === 'good') expect(await shown(id), label).toBe(before.replace('open', 'cleared'));
          else if (kind === 'brief' && brief === 'refused') expect(await shown(id), label).toContain(`open: The start of this work order was refused for its brief: brief-rejected. `);
          else expect(await shown(id), label).toBe(before);
        }
      }
    }
  });

  it('records nothing when the host could not take a good brief', async () => {
    const failures = [
      { check: 0, stderr: 'sh: 9: cannot create ./.brief-0a.tmp: No space left on device', text: 'Unable to place brief prose: sh: 9' },
      { check: 255, stderr: 'ssh: connect to host host-1 port 22: Connection timed out', text: 'Unable to check the lane folder: ssh: connect' },
    ];
    for (const { check, stderr, text } of failures) {
      const run = async (argv: readonly string[], options?: { readonly input?: string }) => {
        const exitCode = options?.input !== undefined ? 1 : argv[0] === 'sh' ? check : 0;
        return { exitCode, stdout: '', stderr: exitCode === 0 ? '' : stderr };
      };
      const adapter = new AttemptArtifactAdapter({ executor: { run } as never });
      const placed = await adapter.placeFrozenBrief({ attemptId: 'attempt-1', worktreePath: '/srv/lanes/one', proseMarkdown: 'text', manifestJson: '{}' });
      const reason = placed.outcome === 'refused' ? placed.reason : '';
      expect(reason).toContain(text);
      expect(await note('wo-host', {}, incomplete(`brief-rejected: ${reason}`))).toBe('done');
      expect(await shown('wo-host')).toBe('none');
    }
  });

  it('writes a repeat once, a new reason as a new summary, and opens a cleared notice again', async () => {
    const stored = async () => (await runtime.coordination.listAttentionItems.listAttentionItems({ kind: 'start-refused' })).items.map(({ item }) => item);
    for (const attemptId of ['attempt-1', 'attempt-2']) await note('wo-a', TWICE, { ...incomplete(TWICE_REASON), attemptId } as StartLaneRunResult);
    expect(await stored()).toMatchObject([{ state: 'open', raisedCount: 1 }]);
    await note('wo-a', { prNotes: undefined }, { outcome: 'refused', reason: 'pr-notes-missing' });
    expect(await stored()).toMatchObject([{ state: 'open', summary: expect.stringContaining('brief: pr-notes-missing. ') }]);
    await note('wo-a', {}, { outcome: 'no-capacity' });
    expect(await stored()).toMatchObject([{ state: 'cleared' }]);
    await note('wo-a', TWICE, incomplete(TWICE_REASON));
    expect(await stored()).toMatchObject([{ state: 'open', summary: expect.stringContaining('brief: brief-rejected. ') }]);
  });

  it('names only the code for a reason with a path of a host or a text an item refuses', async () => {
    for (const [id, key] of [['wo-path', '/srv/lanes/one'], ['wo-text', `ghp_${'a'.repeat(36)}`]] as const) {
      const over = { acceptanceChecks: undefined, acceptanceSpec: { ...GOOD.acceptanceSpec, [key]: true } };
      await note(id, over, incomplete('brief-rejected: a detail'));
      expect(await shown(id)).toContain('open: The start of this work order was refused for its brief: brief-rejected. ');
    }
  });

  const noticeOf = (text: string) =>
    `open: The start of this work order was refused for its brief: ${text}. The same brief is refused again: start it with a corrected brief, or close the work order.`;
  /** The answer a command gives its caller for the same brief. */
  const answerOf = (over: object) => startBriefRefusal({ ...GOOD, workOrderId: 'wo-answer', ...over } as never, { repository: 'https://example.com/other.git' });

  it('records a malformed list of expected artifacts and leaves the open notice open', async () => {
    const cases: readonly (readonly [unknown, string])[] = [
      [['../escape'], 'brief-rejected (expectedArtifacts, entry 1)'],
      [['docs/out.md', '/etc/a'], 'brief-rejected (expectedArtifacts, entry 2)'],
      [[42], 'brief-rejected (expectedArtifacts, entry 1)'],
      ['docs/out.md', 'brief-rejected (expectedArtifacts)'],
      [null, 'brief-rejected (expectedArtifacts)'],
      [{ 0: 'docs/out.md' }, 'brief-rejected (expectedArtifacts)'],
    ];
    for (const [index, [expectedArtifacts, text]] of cases.entries()) {
      const id = `wo-list-${index}`;
      await raise(id, 'proj-1');
      expect(await note(id, { expectedArtifacts }, incomplete('brief-rejected: a detail'))).toBe('done');
      expect(await shown(id)).toBe(noticeOf(text));
    }
  });

  it('names no text of the brief, for an expected artifact or a key of the acceptance spec', async () => {
    const texts = [
      'C:\\Users\\alice\\out.md', '\\\\host\\share\\alice', 'x;/home/alice\\y', '{/home/alice/x\\', 'C:Users/alice/x', '../alice/out.md',
    ];
    for (const [index, text] of texts.entries()) {
      expect(await note(`wo-entry-${index}`, { expectedArtifacts: [text] }, incomplete('brief-rejected: a detail'))).toBe('done');
      expect(await shown(`wo-entry-${index}`), text).toBe(noticeOf('brief-rejected (expectedArtifacts, entry 1)'));
    }
    for (const [index, text] of [...texts, 'alice'].entries()) {
      const over = { acceptanceChecks: undefined, acceptanceSpec: { ...GOOD.acceptanceSpec, [text]: true } };
      expect(answerOf(over), text).toContain(text);
      expect(await note(`wo-key-${index}`, over, incomplete('brief-rejected: a detail'))).toBe('done');
      expect(await shown(`wo-key-${index}`), text).toBe(noticeOf('brief-rejected'));
    }
  });

  it('names only the code for a file address, a path in brackets and a path from the home folder', async () => {
    for (const [id, key] of [['wo-file', 'file:///home/op/x'], ['wo-bracket', '[/etc/hosts]'], ['wo-home', '~/work/x']] as const) {
      const over = { acceptanceChecks: undefined, acceptanceSpec: { ...GOOD.acceptanceSpec, [key]: true } };
      expect(await note(id, over, incomplete('brief-rejected: a detail'))).toBe('done');
      expect(await shown(id)).toBe(noticeOf('brief-rejected'));
    }
  });

  // The full reason stays in the answer of the command; the notice names the code.
  it('keeps the full reason for a path inside the repository and for a web address', async () => {
    for (const [id, key] of [['wo-repo', 'packages/a/b.ts'], ['wo-web', 'https://example.com/a']] as const) {
      const over = { acceptanceChecks: undefined, acceptanceSpec: { ...GOOD.acceptanceSpec, [key]: true } };
      expect(answerOf(over)).toBe(`brief-rejected: AcceptanceSpec has an unknown key: ${key}`);
      expect(await note(id, over, incomplete('brief-rejected: a detail'))).toBe('done');
      expect(await shown(id)).toBe(noticeOf('brief-rejected'));
    }
  });
});
